import { osc, filt, envGain, chain, noiseSource } from './synth.js';

/**
 * Procedural adaptive score (original, WebAudio synthesis only). Owned and driven by AudioSystem:
 *   const m = new Music(audio, outNode); m.update(dt) each frame; m.setVolume(v); m.dispose()
 *
 * Three layers crossfade on top of each other over a shared 16th-note clock (lookahead scheduler on
 * ctx.currentTime, so it never drifts with the frame rate):
 *   pad      calm exploration: slow-gliding detuned chord pad + sparse bell notes (always on)
 *   groove   kick / clap / hats / bass when enemies are engaged or a mission is running
 *   intense  16th hats, staccato ostinato, low stabs and tom fills for big destruction or a boss fight
 * Read-only state: music.levels {pad, groove, intense} (current targets), music.heat (0..1 destruction).
 * Key: D minor, i-VI-III-VII (two bars per chord), 104 BPM.
 */
const BPM = 104;
const SIXTEENTH = 60 / BPM / 4;
const LOOKAHEAD = 0.16;
const midi = (n) => 440 * Math.pow(2, (n - 69) / 12);
// chord tones as MIDI notes (pad voicing) + bass root
const CHORDS = [
  { pad: [50, 57, 62, 65], root: 38 }, // Dm   (D3 A3 D4 F4)
  { pad: [50, 58, 62, 65], root: 34 }, // Bb   (D3 Bb3 D4 F4)
  { pad: [48, 57, 60, 65], root: 41 }, // F    (C3 A3 C4 F4)
  { pad: [48, 55, 60, 64], root: 36 }, // C    (C3 G3 C4 E4)
];
const PENTA = [62, 65, 67, 69, 72, 74, 77, 79]; // D minor pentatonic, bells
const BASS_PAT = [1, 0, 0.6, 1, 0, 0.6, 1, 0.7]; // 8th-note velocities
const OST = [0, 2, 1, 2, 3, 2, 1, 2]; // ostinato chord-tone indices per 16th

export class Music {
  constructor(audio, out) {
    this.audio = audio;
    this.game = audio.game;
    const ctx = (this.ctx = audio.ctx);
    this.noise = audio.noise;
    this.low = this.game.quality === 'low';
    this.volume = 0.42;
    this.levels = { pad: 1, groove: 0, intense: 0 };
    this._lv = { pad: 0, groove: 0, intense: 0 }; // JS-side estimate of each layer's audible level
    this.heat = 0;
    this.combat = 0;
    this.boss = false;
    this._hold = { groove: 0, intense: 0 };
    this._scanT = 0;
    this.step = 0;
    this.next = ctx.currentTime + 0.1;

    this.bus = ctx.createGain();
    this.bus.gain.value = this.volume;
    this.bus.connect(out);
    this.layer = {};
    for (const k of ['pad', 'groove', 'intense']) {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(this.bus);
      this.layer[k] = g;
    }
    this.layer.pad.gain.setTargetAtTime(1, ctx.currentTime, 2.5); // fade in on start
    // send a little of the music into the reverb for space
    if (audio.reverbIn) {
      const s = ctx.createGain();
      s.gain.value = 0.25;
      this.bus.connect(s).connect(audio.reverbIn);
    }
    this._buildPad();

    const ev = this.game.events;
    this._offs = [
      ev.on?.('building:collapsed', (d) => this._bump(0.75, d?.position)),
      ev.on?.('building:damaged', (d) => this._bump(Math.min((d?.power ?? 0) / 60000, 0.12), d?.position)),
      ev.on?.('damage', (d) => {
        if (d && d.power >= 6000) this._bump(Math.min(d.power / 200000, 0.08), d.center);
      }),
      ev.on?.('mission:started', () => {
        this._hold.groove = Math.max(this._hold.groove, 10);
      }),
    ];
  }

  // ------------------------------------------------------------ pad (persistent oscillators that glide)
  _buildPad() {
    const ctx = this.ctx;
    const t = ctx.currentTime;
    this.padLp = filt(ctx, 'lowpass', 700, 0.8);
    const padGain = ctx.createGain();
    padGain.gain.value = 0.16;
    this.padLp.connect(padGain).connect(this.layer.pad);
    // slow filter breathing
    this.padLfo = osc(ctx, 'sine', 0.07, t, null);
    const lfoG = ctx.createGain();
    lfoG.gain.value = 260;
    this.padLfo.connect(lfoG).connect(this.padLp.frequency);
    this.padVoices = [];
    const notes = CHORDS[0].pad;
    for (let i = 0; i < notes.length; i++) {
      const detunes = this.low ? [0] : [-7, 7];
      const oscs = detunes.map((dc) => {
        const o = osc(ctx, i === 0 ? 'triangle' : 'sawtooth', midi(notes[i]), t, null);
        o.detune.value = dc;
        const g = ctx.createGain();
        g.gain.value = (i === 0 ? 0.5 : 0.22) / detunes.length;
        o.connect(g).connect(this.padLp);
        return o;
      });
      this.padVoices.push(oscs);
    }
    this.bellBus = ctx.createGain();
    this.bellBus.gain.value = 1;
    this.bellBus.connect(this.layer.pad);
  }

  _padChord(ci, t) {
    const notes = CHORDS[ci].pad;
    this.padVoices.forEach((oscs, i) => {
      for (const o of oscs) o.frequency.setTargetAtTime(midi(notes[i]), t, 0.18);
    });
  }

  // ------------------------------------------------------------ intensity
  _bump(v, pos) {
    if (!(v > 0)) return;
    const cam = this.game.camera?.position;
    if (pos && cam && pos.x !== undefined) {
      const d = Math.hypot(pos.x - cam.x, pos.z - cam.z);
      if (d > 600) return;
      v *= d > 200 ? 0.5 : 1;
    }
    this.heat = Math.min(1.2, this.heat + v);
  }

  _scan() {
    // enemies engaging the hero nearby, boss alive, mission running
    const g = this.game;
    const hero = g.hero;
    const en = g.npcs?.enemies;
    let engaged = 0;
    this.boss = false;
    if (en?.list && hero) {
      for (const e of en.list) {
        if (!e.alive) continue;
        const p = e.pos ?? e.position;
        const d = p ? Math.hypot(p.x - hero.position.x, p.z - hero.position.z) : 9999;
        if (e.kind === 'boss' && d < 500) this.boss = true;
        if (d < 130 && (e.state === 'alert' || e.state === 'attack' || e.state === 'cover')) engaged++;
      }
    }
    const m = g.missions?.active;
    if (m && m.type === 'boss') this.boss = this.boss || !!m.boss?.alive;
    this.combat = Math.min(1, engaged / 2 + (m ? 0.6 : 0));
  }

  _setLayer(k, target, now) {
    if (this.levels[k] === target) return;
    this.levels[k] = target;
    // rise fairly quickly, fall slowly so the music doesn't flap
    this.layer[k].gain.setTargetAtTime(target, now, target > 0.5 ? 0.8 : 2.4);
  }

  setVolume(v) {
    this.volume = v;
    this.bus.gain.setTargetAtTime(v, this.ctx.currentTime, 0.3);
  }

  update(dt) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    this.heat *= Math.exp(-dt / 7);
    this._scanT -= dt;
    if (this._scanT <= 0) {
      this._scanT = 0.5;
      this._scan();
    }
    const h = this._hold;
    if (this.combat > 0.5 || this.heat > 0.3 || this.boss) h.groove = Math.max(h.groove, 8);
    if (this.heat > 0.75 || this.boss) h.intense = Math.max(h.intense, 7);
    h.groove = Math.max(0, h.groove - dt);
    h.intense = Math.max(0, h.intense - dt);
    const intense = h.intense > 0 ? 1 : 0;
    const groove = h.groove > 0 || intense ? 1 : 0;
    const dead = this.game.hero && !this.game.hero.alive;
    this._setLayer('intense', dead ? 0 : intense, now);
    this._setLayer('groove', dead ? 0 : groove, now);
    this._setLayer('pad', intense ? 0.6 : 1, now);
    for (const k in this._lv) this._lv[k] += (this.levels[k] - this._lv[k]) * (1 - Math.exp(-dt / (this.levels[k] > this._lv[k] ? 0.8 : 2.4)));

    // lookahead scheduler
    if (this.next < now - 0.2) this.next = now + 0.05; // after a stall / suspend: resync, don't burst
    let n = 0;
    while (this.next < now + LOOKAHEAD && n++ < 16) {
      this._schedule(this.step, this.next);
      this.next += SIXTEENTH;
      this.step++;
    }
  }

  // ------------------------------------------------------------ sequencer
  _schedule(step, t) {
    const s16 = step % 16; // position in bar
    const bar = Math.floor(step / 16);
    const ci = Math.floor(bar / 2) % CHORDS.length;
    const chord = CHORDS[ci];
    if (s16 === 0 && bar % 2 === 0) this._padChord(ci, t);
    const lv = this._lv;

    // pad layer: sparse bells
    if (lv.pad > 0.05 && s16 % 4 === 0 && Math.random() < (this.levels.intense ? 0.06 : 0.2)) {
      this._bell(midi(PENTA[(Math.random() * PENTA.length) | 0]), t, 0.06 + Math.random() * 0.04);
    }

    if (lv.groove > 0.02) {
      if (s16 === 0 || s16 === 8 || (s16 === 14 && bar % 2 === 1)) this._kick(t, s16 === 14 ? 0.6 : 1);
      if (s16 === 4 || s16 === 12) this._clap(t, 0.5);
      if (s16 % 2 === 0) this._hat(t, s16 % 4 === 2 ? 0.16 : 0.09, 0.035);
      if (s16 % 2 === 0) {
        const v = BASS_PAT[s16 / 2];
        if (v) this._bass(midi(chord.root + (s16 === 6 ? 12 : 0)), t, v * 0.32, SIXTEENTH * 1.7);
      }
    }

    if (lv.intense > 0.02) {
      if (s16 % 2 === 1) this._hat(t, 0.07, 0.025);
      if (!this.low || s16 % 2 === 0) {
        const tone = chord.pad[1 + (OST[s16 % 8] % 3)] + 12;
        this._pluck(midi(tone), t, 0.09);
      }
      if (s16 === 0) this._stab(midi(chord.root + 12), t, 0.2);
      if (bar % 4 === 3 && s16 >= 12) this._tom(t, 120 - (s16 - 12) * 18, 0.35);
      if (s16 === 0 && bar % 4 === 0) this._crash(t, 0.12);
    }
  }

  // ------------------------------------------------------------ instruments (fire-and-forget nodes)
  _bell(f, t, v) {
    const ctx = this.ctx;
    const a = osc(ctx, 'sine', f, t, 1.6);
    const b = osc(ctx, 'triangle', f * 2.005, t, 0.8);
    const g = envGain(ctx, t, v, 0.005, 1.5);
    const g2 = envGain(ctx, t, v * 0.3, 0.003, 0.6);
    a.connect(g).connect(this.bellBus);
    b.connect(g2).connect(this.bellBus);
  }

  _kick(t, v) {
    const ctx = this.ctx;
    const o = osc(ctx, 'sine', 140, t, 0.35);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    chain(o, envGain(ctx, t, 0.9 * v, 0.002, 0.3), this.layer.groove);
  }

  _clap(t, v) {
    const ctx = this.ctx;
    const n = noiseSource(ctx, this.noise, 'white', t, 0.18);
    chain(n, filt(ctx, 'bandpass', 1700, 1.2), envGain(ctx, t, v, 0.002, 0.15), this.layer.groove);
    const o = osc(ctx, 'triangle', 190, t, 0.1);
    chain(o, envGain(ctx, t, v * 0.35, 0.001, 0.08), this.layer.groove);
  }

  _hat(t, v, len) {
    const ctx = this.ctx;
    const dest = v < 0.08 ? this.layer.intense : this.layer.groove;
    const n = noiseSource(ctx, this.noise, 'white', t, len + 0.02);
    chain(n, filt(ctx, 'highpass', 7500, 0.7), envGain(ctx, t, v, 0.001, len), dest);
  }

  _bass(f, t, v, len) {
    const ctx = this.ctx;
    const o = osc(ctx, 'square', f, t, len + 0.05);
    const lp = filt(ctx, 'lowpass', 900, 4);
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(180, t + len);
    chain(o, lp, envGain(ctx, t, v, 0.004, len), this.layer.groove);
  }

  _pluck(f, t, v) {
    const ctx = this.ctx;
    const o = osc(ctx, 'sawtooth', f, t, 0.16);
    const lp = filt(ctx, 'lowpass', 3000, 3);
    lp.frequency.setValueAtTime(3200, t);
    lp.frequency.exponentialRampToValueAtTime(400, t + 0.12);
    chain(o, lp, envGain(ctx, t, v, 0.002, 0.13), this.layer.intense);
  }

  _stab(f, t, v) {
    const ctx = this.ctx;
    const lp = filt(ctx, 'lowpass', 1800, 2);
    lp.frequency.setValueAtTime(1800, t);
    lp.frequency.exponentialRampToValueAtTime(220, t + 0.5);
    const g = envGain(ctx, t, v, 0.01, 0.55);
    lp.connect(g).connect(this.layer.intense);
    for (const r of [1, 1.5, 0.5]) {
      const o = osc(ctx, 'sawtooth', f * r, t, 0.6);
      o.detune.value = (Math.random() - 0.5) * 14;
      o.connect(lp);
    }
  }

  _tom(t, f, v) {
    const ctx = this.ctx;
    const o = osc(ctx, 'sine', f, t, 0.3);
    o.frequency.exponentialRampToValueAtTime(f * 0.5, t + 0.25);
    chain(o, envGain(ctx, t, v, 0.002, 0.25), this.layer.intense);
  }

  _crash(t, v) {
    const ctx = this.ctx;
    const n = noiseSource(ctx, this.noise, 'white', t, 1.8);
    chain(n, filt(ctx, 'highpass', 4500, 0.5), envGain(ctx, t, v, 0.003, 1.7), this.layer.intense);
  }

  dispose() {
    try {
      const t = this.ctx.currentTime;
      this.bus.gain.setTargetAtTime(0, t, 0.3);
      for (const v of this.padVoices) for (const o of v) o.stop(t + 1.5);
      this.padLfo.stop(t + 1.5);
    } catch {
      /* */
    }
    for (const off of this._offs) if (typeof off === 'function') off();
  }
}

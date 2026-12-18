/**
 * Adaptive procedural score (original; WebAudio synths only). Orchestral-electronic hybrid in D minor,
 * 100 BPM, 4-bar loop  Dm – B♭ – F – C  (i – VI – III – VII).
 *
 *   const m = new Music(ctx, outNode, noiseBufs, quality); m.start(); m.update() every frame
 *   m.setState('explore' | 'flight' | 'combat' | 'epic')   crossfades layers starting on the next beat
 *   m.state / m.pending
 *
 * Layers (each its own gain; only layers that are audible get notes scheduled):
 *   pad   – detuned saw strings/synth pad, filter opens with intensity
 *   bass  – sub + saw; whole notes when calm, driving 8ths in combat/epic
 *   perc  – shaker (flight), kick/snare/hats (combat), + taiko toms (epic)
 *   motif – heroic brass-like lead (filter-swelled saws) playing the theme
 *   arp   – 16th-note plucked arpeggio
 */
const BPM = 100;
const STEP = 60 / BPM / 4; // 16th note
const LOOKAHEAD = 0.3;

const MIX = {
  explore: { pad: 0.5, bass: 0.22, perc: 0, motif: 0.16, arp: 0 },
  flight: { pad: 0.42, bass: 0.3, perc: 0.16, motif: 0.38, arp: 0.22 },
  combat: { pad: 0.32, bass: 0.5, perc: 0.55, motif: 0.18, arp: 0.36 },
  epic: { pad: 0.45, bass: 0.55, perc: 0.75, motif: 0.55, arp: 0.38 },
};
const LAYERS = ['pad', 'bass', 'perc', 'motif', 'arp'];

// chords per bar (midi)
const PAD = [
  [62, 65, 69],
  [62, 65, 70],
  [60, 65, 69],
  [60, 64, 67],
];
const ROOT = [38, 34, 41, 36]; // bass roots (D2, Bb1, F2, C2)
const ARP = [
  [62, 65, 69, 74],
  [58, 62, 65, 70],
  [60, 65, 69, 72],
  [60, 64, 67, 72],
];
// theme: [step in 64-step phrase, midi, length in steps]
const MOTIF = [
  [0, 62, 6], [6, 69, 2], [8, 74, 4], [12, 72, 2], [14, 74, 2],
  [16, 77, 8], [24, 74, 4], [28, 70, 4],
  [32, 72, 6], [38, 69, 2], [40, 72, 4], [44, 77, 4],
  [48, 76, 12], [60, 72, 4],
];
// answer phrase (calmer, lower) for alternate loops
const MOTIF_B = [
  [0, 69, 8], [8, 67, 4], [12, 65, 4],
  [16, 65, 12], [28, 62, 4],
  [32, 64, 6], [38, 65, 2], [40, 69, 8],
  [48, 67, 16],
];

const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

export class Music {
  constructor(ctx, out, noise, quality = 'medium') {
    this.ctx = ctx;
    this.noise = noise;
    this.low = quality === 'low';
    this.state = 'explore';
    this.pending = null;
    this.step = 0;
    this.nextT = 0;
    this.running = false;
    this.bus = ctx.createGain();
    this.bus.gain.value = 0.55;
    // gentle glue + air
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 35;
    this.bus.connect(hp).connect(out);
    this.layer = {};
    this.level = {}; // target level per layer
    this.liveUntil = {}; // schedule notes until this ctx time even if target is 0 (fade tails)
    for (const l of LAYERS) {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(this.bus);
      this.layer[l] = g;
      this.level[l] = 0;
      this.liveUntil[l] = 0;
    }
    // pad tone colour
    this.padLP = ctx.createBiquadFilter();
    this.padLP.type = 'lowpass';
    this.padLP.frequency.value = 900;
    this.padLP.Q.value = 0.8;
    this.padLP.connect(this.layer.pad);
    // simple stereo-ish delay on the motif (feedback echo, dotted 8th)
    this.motifIn = ctx.createGain();
    const dl = ctx.createDelay(1);
    dl.delayTime.value = STEP * 3;
    const fb = ctx.createGain();
    fb.gain.value = 0.28;
    const dlp = ctx.createBiquadFilter();
    dlp.type = 'lowpass';
    dlp.frequency.value = 2200;
    this.motifIn.connect(this.layer.motif);
    this.motifIn.connect(dl);
    dl.connect(dlp).connect(fb).connect(dl);
    const wet = ctx.createGain();
    wet.gain.value = 0.35;
    dlp.connect(wet).connect(this.layer.motif);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.nextT = this.ctx.currentTime + 0.1;
    this.step = 0;
    this._applyMix(this.state, this.nextT, 2.5);
  }

  setState(s) {
    if (!MIX[s] || (s === this.state && !this.pending) || s === this.pending) return;
    this.pending = s === this.state ? null : s;
  }

  _applyMix(s, t, tc) {
    const mix = MIX[s];
    for (const l of LAYERS) {
      const v = mix[l];
      const g = this.layer[l].gain;
      g.cancelScheduledValues(t);
      g.setTargetAtTime(v, t, tc);
      this.level[l] = v;
      if (v > 0) this.liveUntil[l] = Infinity;
      else if (this.liveUntil[l] === Infinity) this.liveUntil[l] = t + tc * 5;
    }
    const bright = s === 'epic' ? 2600 : s === 'combat' ? 1700 : s === 'flight' ? 1400 : 900;
    this.padLP.frequency.setTargetAtTime(bright, t, tc * 2);
  }

  update() {
    if (!this.running) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    if (this.nextT < now - 0.2) this.nextT = now + 0.05; // resync after a suspend / long stall
    let guard = 0;
    while (this.nextT < now + LOOKAHEAD && guard++ < 16) {
      const t = this.nextT;
      // crossfade on the beat (bigger moves wait for the bar so phrases stay musical)
      if (this.pending) {
        const toEpic = this.pending === 'epic';
        const onBar = this.step % 16 === 0;
        const onBeat = this.step % 4 === 0;
        if ((toEpic && onBeat) || (!toEpic && (onBar || (this.pending === 'combat' && onBeat)))) {
          const from = this.state;
          this.state = this.pending;
          this.pending = null;
          this._applyMix(this.state, t, (60 / BPM) * (toEpic ? 0.25 : 0.6));
          if (toEpic && from !== 'epic') this._stinger(t);
        }
      }
      this._scheduleStep(this.step, t);
      this.step = (this.step + 1) % 128;
      this.nextT += STEP;
    }
  }

  _live(l, t) {
    return this.liveUntil[l] > t;
  }

  _scheduleStep(step, t) {
    const s = this.state;
    const bar = Math.floor(step / 16) % 4;
    const inBar = step % 16;
    const phrase = Math.floor(step / 64); // 0/1 → A / B theme
    // ---- pad: new chord each bar
    if (inBar === 0 && this._live('pad', t)) this._pad(PAD[bar], t, STEP * 16);
    // ---- bass
    if (this._live('bass', t)) {
      const r = ROOT[bar];
      if (s === 'combat' || s === 'epic') {
        if (inBar % 2 === 0) this._bass(inBar % 4 === 2 ? r + 12 : r, t, STEP * 1.7, inBar % 4 === 0 ? 1 : 0.7);
      } else if (s === 'flight') {
        if (inBar === 0 || inBar === 6 || inBar === 10) this._bass(r, t, STEP * (inBar === 0 ? 6 : 4), 0.9);
      } else if (inBar === 0) this._bass(r, t, STEP * 15, 0.8);
    }
    // ---- percussion
    if (this._live('perc', t)) {
      if (s === 'flight') {
        if (inBar % 2 === 0) this._hat(t, inBar % 4 === 2 ? 0.5 : 0.25, 0.05);
        if (inBar === 0) this._kick(t, 0.5);
      } else {
        if (inBar % 8 === 0 || (s === 'epic' && inBar === 10)) this._kick(t, 1);
        if (inBar === 4 || inBar === 12) this._snare(t, 0.8);
        if (inBar % 2 === 0) this._hat(t, inBar % 4 === 2 ? 0.45 : 0.25, 0.04);
        else if (s === 'epic') this._hat(t, 0.15, 0.03);
        if (s === 'epic' && (inBar === 14 || inBar === 15) && bar === 3) this._tom(t, inBar === 14 ? 1 : 0.8, 0.85);
        if (s === 'epic' && inBar === 0 && bar % 2 === 0) this._tom(t, 1, 0.55);
      }
    }
    // ---- arp
    if (this._live('arp', t)) {
      const notes = ARP[bar];
      const pat = [0, 1, 2, 3, 2, 1, 2, 3];
      const n = notes[pat[inBar % 8]] + (inBar >= 8 && s === 'epic' ? 12 : 0);
      this._pluck(n, t, inBar % 4 === 0 ? 0.9 : 0.6);
    }
    // ---- motif
    if (this._live('motif', t)) {
      const theme = s === 'explore' ? (phrase ? MOTIF_B : null) : phrase && s !== 'epic' ? MOTIF_B : MOTIF;
      if (theme) {
        const st = step % 64;
        for (const [at, m, len] of theme) if (at === st) this._lead(m + (s === 'explore' ? -12 : 0), t, len * STEP, s === 'epic');
      }
    }
  }

  // ------------------------------------------------------------ instruments
  _env(t, peak, a, d, sustainEnd) {
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + a);
    if (sustainEnd) g.gain.setValueAtTime(peak, sustainEnd);
    g.gain.exponentialRampToValueAtTime(0.0001, (sustainEnd ?? t + a) + d);
    return g;
  }

  _osc(type, f, t, end, detune = 0) {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.value = f;
    o.detune.value = detune;
    o.start(t);
    o.stop(end + 0.05);
    return o;
  }

  _pad(chord, t, len) {
    const end = t + len;
    const g = this._env(t, 0.09, len * 0.35, len * 0.4, t + len * 0.62);
    g.connect(this.padLP);
    for (const m of chord) {
      const f = mtof(m);
      this._osc('sawtooth', f, t, end + len * 0.4, -7).connect(g);
      if (!this.low) this._osc('sawtooth', f, t, end + len * 0.4, 8).connect(g);
    }
    // low octave of the root for body
    this._osc('triangle', mtof(chord[0] - 12), t, end + len * 0.4).connect(g);
  }

  _bass(m, t, len, vel) {
    const ctx = this.ctx;
    const f = mtof(m);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 4;
    lp.frequency.setValueAtTime(220 + 900 * vel, t);
    lp.frequency.exponentialRampToValueAtTime(160, t + Math.min(len, 0.3));
    const g = this._env(t, 0.32 * vel, 0.008, Math.max(0.08, len * 0.6), t + len * 0.4);
    this._osc('sawtooth', f, t, t + len).connect(lp);
    lp.connect(g);
    const sub = this._osc('sine', f, t, t + len);
    const sg = this._env(t, 0.4 * vel, 0.01, Math.max(0.08, len * 0.6), t + len * 0.4);
    sub.connect(sg);
    g.connect(this.layer.bass);
    sg.connect(this.layer.bass);
  }

  _noise(type, t, dur) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noise[type];
    s.loop = true;
    s.start(t, Math.random() * 1.5);
    s.stop(t + dur + 0.05);
    return s;
  }

  _kick(t, vel) {
    const o = this._osc('sine', 140, t, t + 0.35);
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.16);
    o.connect(this._env(t, 0.8 * vel, 0.002, 0.3)).connect(this.layer.perc);
  }

  _snare(t, vel) {
    const ctx = this.ctx;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1900;
    bp.Q.value = 0.7;
    this._noise('white', t, 0.22).connect(bp).connect(this._env(t, 0.45 * vel, 0.001, 0.18)).connect(this.layer.perc);
    const o = this._osc('triangle', 210, t, t + 0.12);
    o.frequency.exponentialRampToValueAtTime(150, t + 0.08);
    o.connect(this._env(t, 0.3 * vel, 0.001, 0.09)).connect(this.layer.perc);
  }

  _hat(t, vel, dur) {
    const hp = this.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 7000;
    this._noise('white', t, dur + 0.02).connect(hp).connect(this._env(t, 0.22 * vel, 0.001, dur)).connect(this.layer.perc);
  }

  _tom(t, vel, pitch) {
    const o = this._osc('sine', 110 * pitch, t, t + 0.6);
    o.frequency.exponentialRampToValueAtTime(48 * pitch, t + 0.4);
    o.connect(this._env(t, 0.75 * vel, 0.003, 0.5)).connect(this.layer.perc);
    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 600;
    this._noise('brown', t, 0.3).connect(lp).connect(this._env(t, 0.4 * vel, 0.002, 0.25)).connect(this.layer.perc);
  }

  _pluck(m, t, vel) {
    const ctx = this.ctx;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 3;
    lp.frequency.setValueAtTime(3200, t);
    lp.frequency.exponentialRampToValueAtTime(500, t + 0.14);
    this._osc(this.low ? 'triangle' : 'square', mtof(m), t, t + 0.22).connect(lp);
    lp.connect(this._env(t, 0.1 * vel, 0.002, 0.18)).connect(this.layer.arp);
  }

  _lead(m, t, len, big) {
    const ctx = this.ctx;
    const f = mtof(m);
    const end = t + len;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 1.5;
    // brass swell: filter opens over the attack
    lp.frequency.setValueAtTime(500, t);
    lp.frequency.linearRampToValueAtTime(big ? 3200 : 2200, t + Math.min(0.12, len * 0.5));
    lp.frequency.exponentialRampToValueAtTime(big ? 1600 : 1100, end);
    const g = this._env(t, 0.13, 0.05, 0.18, Math.max(t + 0.06, end - 0.05));
    lp.connect(g).connect(this.motifIn);
    const vib = ctx.createOscillator();
    vib.frequency.value = 5.2;
    const vg = ctx.createGain();
    vg.gain.value = 0;
    vg.gain.setValueAtTime(0, t);
    vg.gain.linearRampToValueAtTime(len > 0.5 ? 9 : 3, t + Math.min(len, 0.6));
    vib.connect(vg);
    vib.start(t);
    vib.stop(end + 0.3);
    const voices = big && !this.low ? [-9, 0, 9, 1200] : this.low ? [0] : [-6, 6];
    for (const d of voices) {
      const o = this._osc('sawtooth', f, t, end + 0.25, d);
      vg.connect(o.detune);
      o.connect(lp);
    }
  }

  _stinger(t) {
    // epic entrance: low boom + reverse-ish noise swell into a crash
    this._tom(t, 1.2, 0.6);
    this._kick(t, 1.2);
    const hp = this.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 3000;
    this._noise('white', t, 1.6).connect(hp).connect(this._env(t, 0.25, 0.005, 1.5)).connect(this.layer.perc);
  }
}

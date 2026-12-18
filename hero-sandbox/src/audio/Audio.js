import * as THREE from 'three';
import { makeNoise, resolveOneShot, resolveLoop, REACH, DELAYED } from './synth.js';

/**
 * Procedural WebAudio sound system (no asset files). Owned by the UI/Audio agent.
 *
 *   audio.unlock()                                   resume AudioContext (auto on first touch/click/key too)
 *   audio.play(name, { position?, volume?, pitch?, intensity? })   one-shot; returns nothing useful
 *       position: THREE.Vector3 (world) — distance attenuation, stereo pan relative to camera, air absorption
 *                 (distant = muffled) and speed-of-sound delay for big sounds (explosions heard late!)
 *       volume:   0..2 (default 1)    pitch: playback multiplier (default 1)
 *       intensity: 0.3..3 size of the event (longer tails / more debris grains); defaults from volume
 *   audio.loop(name, { position?, volume?, pitch? }) -> { setVolume(v), setPitch(p), setPosition(v3), stop(fade?) }
 *       Pass a live Vector3 (e.g. hero.position) as position and the loop follows it automatically.
 *   audio.update(dt)                                 listener follows camera; ambience reacts to hero speed
 *   audio.setVolume(v) / audio.volume                master volume 0..1 (persisted by the UI settings)
 *
 * Sound names: punch, smash, explosion, crumble, glass, whoosh, sonic_boom, beam (loop), freeze (loop), zap,
 *   thruster (loop), missile, repulsor, roar, land_heavy, wind (loop), ui_click, ui_select, traffic (loop).
 *   Unknown names fall back to a soft blip (one-shot) / hum (loop) — never throws.
 *
 * Automatic sounds (callers don't need to do these):
 *   `damage` events → impact sound scaled by power/kind, unless a positioned play() happened near it within 120 ms
 *   `building:collapsed` → long crumble rumble · `hero:land` with speed > 12 → land_heavy · `hero:fly` → whoosh
 *   city ambience (wind + distant traffic), wind rises with hero speed/altitude.
 */
const MAX_VOICES = 24;
const _v = new THREE.Vector3();

export class AudioSystem {
  constructor(game) {
    this.game = game;
    this.ctx = null;
    this.volume = 0.8;
    this.voices = []; // { gain, end, prio }
    this.loops = new Set();
    this.recent = []; // recent positioned plays {pos, t}
    this.autoBudget = 0;
    this._lastAuto = 0;
    this._lastUnlockTry = 0;

    const gesture = () => this.unlock();
    for (const ev of ['touchstart', 'pointerdown', 'keydown', 'mousedown']) addEventListener(ev, gesture, { capture: true, passive: true });

    document.addEventListener('visibilitychange', () => {
      if (!this.ctx) return;
      if (document.hidden) this.ctx.suspend().catch(() => {});
      else if (this._unlocked) this.ctx.resume().catch(() => {});
    });

    const ev = game.events;
    ev.on('damage', (d) => this._onDamage(d));
    ev.on('building:collapsed', ({ building } = {}) => {
      const p = buildingPos(building);
      this.play('crumble', { position: p, volume: 1.4, intensity: 2.5 });
      this.play('smash', { position: p, volume: 1.0, intensity: 2, pitch: 0.7 });
    });
    ev.on('hero:land', ({ speed } = {}) => {
      if (speed > 12) {
        const k = Math.min(speed / 30, 2.5);
        this.play('land_heavy', { position: game.hero?.position, volume: Math.min(0.4 + k * 0.4, 1.5), intensity: k, pitch: 1 / Math.sqrt(game.hero?.scale ?? 1) });
      }
    });
    ev.on('hero:fly', ({ flying } = {}) => this.play('whoosh', { position: game.hero?.position, volume: flying ? 0.7 : 0.4, pitch: flying ? 0.8 : 0.6 }));
  }

  // ------------------------------------------------------------ lifecycle
  unlock() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC({ latencyHint: 'interactive' });
        this._build();
      }
      if (this.ctx.state !== 'running' && !document.hidden) {
        this.ctx.resume().then(() => {
          this._unlocked = true;
          this._startAmbience();
        }).catch(() => {});
      }
      if (this.ctx.state === 'running') {
        this._unlocked = true;
        this._startAmbience();
      }
    } catch {
      /* audio unavailable — stay silent */
    }
  }

  _build() {
    const ctx = this.ctx;
    this.noise = makeNoise(ctx);
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 12;
    comp.ratio.value = 10;
    comp.attack.value = 0.003;
    comp.release.value = 0.25;
    // gentle brick-wall after the compressor so 20 simultaneous explosions never clip
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;
    this.master.connect(comp).connect(limiter).connect(ctx.destination);
    this.sfx = ctx.createGain();
    this.sfx.connect(this.master);
    this.amb = ctx.createGain();
    this.amb.gain.value = 0.5;
    this.amb.connect(this.master);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.05);
  }

  get ready() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  // ------------------------------------------------------------ spatial
  /** -> { gain, pan, cutoff, delay } for a world position (null = 2D/UI). */
  _spatial(name, position) {
    if (!position || REACH[name] === Infinity) return { gain: 1, pan: 0, cutoff: 20000, delay: 0 };
    const cam = this.game.camera;
    if (!cam) return { gain: 1, pan: 0, cutoff: 20000, delay: 0 };
    const reach = REACH[name] ?? 150;
    const d = cam.position.distanceTo(position);
    const ref = reach * 0.08 + 4;
    const gain = 1 / (1 + Math.pow(Math.max(0, d - 2) / ref, 1.4));
    _v.copy(position).applyMatrix4(cam.matrixWorldInverse);
    const lateral = Math.hypot(_v.x, _v.z) || 1;
    const pan = Math.max(-1, Math.min(1, _v.x / lateral)) * 0.75 * Math.min(1, d / 4);
    const cutoff = Math.max(500, 18000 * Math.exp(-d / (reach * 0.6)));
    const delay = DELAYED.has(name) && d > 40 ? Math.min(d / 343, 2.5) : 0;
    return { gain, pan, cutoff, delay, d };
  }

  _makeOut(sp, vol) {
    const ctx = this.ctx;
    const g = ctx.createGain();
    g.gain.value = vol * sp.gain;
    let node = g;
    if (sp.cutoff < 17000) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = sp.cutoff;
      node.connect(lp);
      node = lp;
    }
    if (sp.pan && ctx.createStereoPanner) {
      const pn = ctx.createStereoPanner();
      pn.pan.value = sp.pan;
      node.connect(pn);
      node = pn;
    }
    return { input: g, output: node };
  }

  // ------------------------------------------------------------ one-shots
  play(name, opts = {}) {
    try {
      if (opts.position) this.recent.push({ pos: opts.position.clone ? opts.position.clone() : opts.position, t: performance.now() });
      if (!this.ready) return;
      const vol = opts.volume ?? 1;
      const sp = this._spatial(name, opts.position);
      const loud = vol * sp.gain;
      if (loud < 0.01) return;
      const now = this.ctx.currentTime;
      this._prune(now);
      if (this.voices.length >= MAX_VOICES) {
        // steal the quietest voice if this one is louder, otherwise drop
        let qi = 0;
        for (let i = 1; i < this.voices.length; i++) if (this.voices[i].prio < this.voices[qi].prio) qi = i;
        if (this.voices[qi].prio > loud) return;
        const v = this.voices.splice(qi, 1)[0];
        v.gain.gain.cancelScheduledValues(now);
        v.gain.gain.setTargetAtTime(0, now, 0.015);
        setTimeout(() => v.output.disconnect(), 200);
      }
      const { input, output } = this._makeOut(sp, vol);
      output.connect(this.sfx);
      const t0 = now + sp.delay + 0.005;
      const pitch = (opts.pitch ?? 1) * (1 + (Math.random() - 0.5) * 0.06); // tiny variation, avoids machine-gun effect
      const intensity = opts.intensity ?? Math.max(0.4, Math.min(vol, 2.5));
      const dur = resolveOneShot(name)(this.ctx, input, t0, pitch, intensity, this.noise) ?? 1;
      const end = t0 + dur;
      this.voices.push({ gain: input, output, end, prio: loud });
      setTimeout(() => { try { output.disconnect(); } catch { /* */ } }, (end - now) * 1000 + 300);
    } catch (e) {
      // never break gameplay because of audio
      if (import.meta.env?.DEV) console.warn('audio.play', name, e);
    }
  }

  _prune(now) {
    if (this.voices.length) this.voices = this.voices.filter((v) => v.end > now);
  }

  // ------------------------------------------------------------ loops
  loop(name, opts = {}) {
    const handle = {
      name, volume: opts.volume ?? 1, pitch: opts.pitch ?? 1, position: opts.position ?? null, alive: true, inner: null, out: null,
      setVolume: (v) => { handle.volume = v; },
      setPitch: (p) => { handle.pitch = p; handle.inner?.setPitch(p); },
      setPosition: (p) => { handle.position = p; },
      stop: (fade = 0.15) => {
        if (!handle.alive) return;
        handle.alive = false;
        this.loops.delete(handle);
        if (handle.inner && this.ctx) {
          const t = this.ctx.currentTime;
          handle.out.input.gain.setTargetAtTime(0, t, fade / 3);
          try { handle.inner.stop(t + fade + 0.1); } catch { /* */ }
          setTimeout(() => { try { handle.out.output.disconnect(); } catch { /* */ } }, (fade + 0.3) * 1000);
        }
      },
    };
    try {
      this.loops.add(handle);
      this._startLoop(handle);
    } catch {
      /* */
    }
    return handle;
  }

  _startLoop(h, bus) {
    if (!this.ctx || h.inner) return;
    const ctx = this.ctx;
    const g = ctx.createGain();
    g.gain.value = 0;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 20000;
    const pn = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
    g.connect(lp).connect(pn).connect(bus ?? h.bus ?? this.sfx);
    h.out = { input: g, output: pn, lp, pn };
    h.inner = resolveLoop(h.name)(ctx, g, this.noise);
    if (h.pitch !== 1) h.inner.setPitch(h.pitch);
    this._applyLoop(h, 0.03);
  }

  _applyLoop(h, tc = 0.06) {
    const sp = this._spatial(h.name, h.position);
    const t = this.ctx.currentTime;
    h.out.input.gain.setTargetAtTime(h.volume * sp.gain, t, tc);
    h.out.lp.frequency.setTargetAtTime(sp.cutoff, t, tc);
    if (h.out.pn.pan) h.out.pn.pan.setTargetAtTime(sp.pan, t, tc);
  }

  // ------------------------------------------------------------ ambience
  _startAmbience() {
    if (this._amb || !this.ctx) return;
    const mk = (name, volume) => {
      const h = this.loop(name, { volume });
      this.loops.delete(h); // managed separately
      h.bus = this.amb;
      if (h.out) {
        // was created on sfx bus; rebuild onto ambience bus
        h.out.output.disconnect();
        h.out.output.connect(this.amb);
      }
      return h;
    };
    this._amb = { wind: mk('wind', 0.12), traffic: mk('traffic', 0.35) };
  }

  _onDamage(d) {
    if (!d || !d.center || d.silent) return;
    const nowMs = performance.now();
    // skip if the power already played a positioned sound here
    this.recent = this.recent.filter((r) => nowMs - r.t < 150);
    const near = (d.radius ?? 2) + 6;
    for (const r of this.recent) if (r.pos.distanceTo?.(d.center) < near) return;
    // throttle: beams call damage every frame
    const p = d.power ?? 100;
    this.autoBudget = Math.min(10, this.autoBudget + (nowMs - this._lastAuto) / 80);
    this._lastAuto = nowMs;
    const cost = p < 400 ? 3 : 1;
    if (this.autoBudget < cost) return;
    this.autoBudget -= cost;
    const kind = d.kind ?? 'blunt';
    const k = Math.min(3, Math.max(0.4, Math.log10(Math.max(p, 10)) - 1.5));
    const vol = Math.min(1.6, 0.35 + k * 0.4);
    const pos = d.center;
    if (kind === 'electric') this.play('zap', { position: pos, volume: vol, intensity: k });
    else if (kind === 'ice') this.play('glass', { position: pos, volume: vol * 0.7, intensity: k, pitch: 1.2 });
    else if (kind === 'explosive' || (kind === 'fire' && p > 2000) || p >= 8000) this.play('explosion', { position: pos, volume: vol, intensity: k, pitch: p > 30000 ? 0.7 : 1 });
    else if (p >= 1200) this.play('smash', { position: pos, volume: vol, intensity: k });
    else if (kind === 'fire' || kind === 'energy') this.play('repulsor', { position: pos, volume: vol * 0.5, pitch: 0.6 });
    else this.play('punch', { position: pos, volume: vol, intensity: k });
    this.recent.pop(); // don't let our own auto play suppress the next event
  }

  // ------------------------------------------------------------ per-frame
  update(_dt) {
    if (!this.ready) return;
    for (const h of this.loops) {
      if (!h.inner) this._startLoop(h);
      else this._applyLoop(h);
    }
    if (this._amb) {
      const hero = this.game.hero;
      const speed = hero ? hero.velocity.length() : 0;
      const alt = hero ? Math.max(0, hero.position.y) : 120;
      const t = Math.min(1, speed / 90 + alt / 400);
      const paused = this.game.paused;
      this._amb.wind.out?.input.gain.setTargetAtTime((0.1 + t * 0.9) * (paused ? 0.3 : 1), this.ctx.currentTime, 0.3);
      this._amb.wind.inner?.setPitch(0.8 + t * 1.6);
      this._amb.traffic.out?.input.gain.setTargetAtTime((0.35 * (1 - Math.min(1, alt / 250))) * (paused ? 0.3 : 1), this.ctx.currentTime, 0.5);
    }
  }
}

function buildingPos(b) {
  if (!b) return null;
  const p = b.center ?? b.position ?? b.mesh?.position ?? b.desc?.position;
  if (!p || p.x === undefined) return null;
  const v = new THREE.Vector3(p.x, p.y ?? 0, p.z);
  const h = b.size?.y ?? b.height ?? 0;
  if (h && (p.y ?? 0) < 1) v.y = h * 0.3;
  return v;
}

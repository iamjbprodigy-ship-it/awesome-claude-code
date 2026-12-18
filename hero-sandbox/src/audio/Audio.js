import * as THREE from 'three';
import { makeNoise, resolveOneShot, resolveLoop, REACH, DELAYED, LOUD } from './synth.js';
import { Music } from './music.js';
import { G } from '../core/Physics.js';

/**
 * Procedural WebAudio sound system (no asset files). Owned by the Game-Feel/Audio agent.
 *
 *   audio.unlock()                                   resume AudioContext (auto on first touch/click/key too)
 *   audio.play(name, { position?, volume?, pitch?, intensity?, noSuppress? })   one-shot
 *       position: THREE.Vector3 (world) — distance attenuation, 3D panning (HRTF on medium/high, equal-power on
 *                 low), air absorption, occlusion by buildings (loud sounds) and speed-of-sound delay for big sounds
 *       volume:   0..2 (default 1)    pitch: playback multiplier (default 1)
 *       intensity: 0.3..3 size of the event (longer tails / more debris grains); defaults from volume
 *   audio.loop(name, { position?, volume?, pitch? }) -> { setVolume(v), setPitch(p), setPosition(v3), stop(fade?) }
 *       Pass a live Vector3 (e.g. hero.position) as position and the loop follows it automatically, with Doppler
 *       pitch shift relative to the listener and throttled occlusion.
 *   audio.update(dt)                                 listener follows camera; reverb/music/ambience adapt
 *   audio.setVolume(v) / audio.volume                master volume 0..1 (persisted by the UI settings)
 *   audio.setMusicVolume(v) / audio.musicVolume      music volume 0..1
 *   audio.duck(amount 0..1, release s)               dip music + ambience (auto under big explosions)
 *   audio.music.state                                'explore' | 'flight' | 'combat' | 'epic'
 *   audio.debug()                                    snapshot for tests: { voices, loops, reverbWet, music, nan }
 *
 * Sound names: punch, smash, explosion, crumble, glass, whoosh, sonic_boom, beam (loop), freeze (loop), zap,
 *   thruster (loop), missile, repulsor, roar, land_heavy, wind (loop), ui_click, ui_select, traffic (loop),
 *   step_ground|road|grass|roof|debris|metal|water|heavy.
 *   Unknown names fall back to a soft blip (one-shot) / hum (loop) — never throws.
 *
 * Automatic sounds (callers don't need to do these):
 *   `damage` events → impact sound scaled by power/kind (skipped when opts.silent, or a positioned play() happened
 *   near it within 150 ms) · `building:collapsed` → long crumble · `hero:land` speed > 12 → land_heavy ·
 *   `hero:fly` → whoosh · `hero:footstep` → surface-aware footsteps · city ambience (wind + traffic) ·
 *   adaptive music (explore/flight → combat → epic).
 */
const MAX_VOICES = 24;
const SPEED_OF_SOUND = 343;
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3();
const _right = new THREE.Vector3();

export class AudioSystem {
  constructor(game) {
    this.game = game;
    this.ctx = null;
    this.volume = 0.8;
    this.musicVolume = 0.6;
    this.voices = []; // { gain, output, end, prio }
    this.loops = new Set();
    this.recent = []; // recent positioned plays {pos, t}
    this.autoBudget = 0;
    this._lastAuto = 0;
    this._rayBudget = 0;
    this._envT = 0;
    this._musicT = 0;
    this._wantState = 'explore';
    this._stateSince = 0;
    this._lastUlt = -1e9;
    this._lastHurt = -1e9;
    this._lastAction = -1e9;
    this._lisPos = new THREE.Vector3();
    this._lisVel = new THREE.Vector3();
    this._occluded = 0;
    this.reverbWet = 0.12;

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
      this.duck(0.45, 2);
    });
    ev.on('hero:land', ({ speed } = {}) => {
      if (speed > 12) {
        const k = Math.min(speed / 30, 2.5);
        this.play('land_heavy', { position: game.hero?.position, volume: Math.min(0.4 + k * 0.4, 1.5), intensity: k, pitch: 1 / Math.sqrt(game.hero?.scale ?? 1), noSuppress: true });
      }
    });
    ev.on('hero:fly', ({ flying } = {}) => this.play('whoosh', { position: game.hero?.position, volume: flying ? 0.7 : 0.4, pitch: flying ? 0.8 : 0.6 }));
    ev.on('hero:footstep', (e) => this._onFootstep(e));
    ev.on('hero:ultimate', () => {
      this._lastUlt = this.game.time;
      this._evalMusic(true);
    });
    ev.on('hero:damaged', () => {
      this._lastHurt = this.game.time;
    });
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
    const low = this.game.quality === 'low';
    this.hrtf = !low;
    this.noise = makeNoise(ctx);
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 12;
    comp.ratio.value = 10;
    comp.attack.value = 0.003;
    comp.release.value = 0.25;
    // brick-wall after the compressor so 20 simultaneous explosions never clip
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;
    this.master.connect(comp).connect(limiter).connect(ctx.destination);
    this.comp = comp;
    this.limiter = limiter;

    // sfx: dry + convolution reverb send
    this.sfx = ctx.createGain();
    this.sfx.connect(this.master);
    this.convolver = ctx.createConvolver();
    this.convolver.buffer = makeImpulse(ctx, low ? 1.3 : 2.6, 2);
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = this.reverbWet;
    const verbHP = ctx.createBiquadFilter();
    verbHP.type = 'highpass';
    verbHP.frequency.value = 180; // keep sub rumble dry so the tail doesn't mud up
    this.sfx.connect(verbHP).connect(this.reverbSend).connect(this.convolver).connect(this.master);

    // ducked buses: ambience + music
    this.duckGain = ctx.createGain();
    this.duckGain.connect(this.master);
    this.amb = ctx.createGain();
    this.amb.gain.value = 0.5;
    this.amb.connect(this.duckGain);
    this.musicGain = ctx.createGain();
    this.musicGain.gain.value = this.musicVolume;
    this.musicGain.connect(this.duckGain);
    this.music = new Music(ctx, this.musicGain, this.noise, this.game.quality);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.8));
    if (this.master) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.05);
  }

  setMusicVolume(v) {
    this.musicVolume = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.6));
    if (this.musicGain) this.musicGain.gain.setTargetAtTime(this.musicVolume * (this.game.paused ? 0.5 : 1), this.ctx.currentTime, 0.1);
  }

  /** Dip music + ambience by `amount` (0..1) and recover over `release` seconds. */
  duck(amount = 0.5, release = 1.2) {
    if (!this.ctx || !this.duckGain) return;
    const g = this.duckGain.gain;
    const t = this.ctx.currentTime;
    const target = Math.max(0.05, 1 - Math.min(1, amount));
    if (t < (this._duckUntil ?? 0) && target >= (this._duckLevel ?? 1)) return; // already deeper
    this._duckLevel = target;
    this._duckUntil = t + 0.15;
    g.cancelScheduledValues(t);
    g.setTargetAtTime(target, t, 0.02);
    g.setTargetAtTime(1, t + 0.15, Math.max(0.05, release / 3));
  }

  get ready() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  // ------------------------------------------------------------ spatial
  /** -> { gain, cutoff, delay, d, occ, flat } for a world position (no position = 2D/UI). */
  _spatial(name, position, wantOcc = false) {
    if (!position || REACH[name] === Infinity) return { gain: 1, cutoff: 20000, delay: 0, d: 0, occ: 0, flat: true };
    const cam = this.game.camera;
    if (!cam) return { gain: 1, cutoff: 20000, delay: 0, d: 0, occ: 0, flat: true };
    const reach = REACH[name] ?? 150;
    const d = cam.position.distanceTo(position);
    const ref = reach * 0.08 + 4;
    let gain = 1 / (1 + Math.pow(Math.max(0, d - 2) / ref, 1.4));
    let cutoff = Math.max(500, 18000 * Math.exp(-d / (reach * 0.6)));
    const delay = DELAYED.has(name) && d > 40 ? Math.min(d / SPEED_OF_SOUND, 2.5) : 0;
    let occ = 0;
    if (wantOcc && d > 8 && gain > 0.02) {
      occ = this._occlusion(cam.position, position, d);
      if (occ) {
        gain *= 1 - 0.55 * occ;
        cutoff = Math.min(cutoff, 900 + 4000 * (1 - occ));
      }
    }
    return { gain, cutoff, delay, d, occ, flat: false };
  }

  /** Single throttled raycast listener -> source through static geometry. 0 = clear, 1 = blocked. */
  _occlusion(from, to, d) {
    if (this._rayBudget <= 0) return 0;
    this._rayBudget--;
    try {
      _d.copy(to).sub(from).divideScalar(d);
      const hit = this.game.physics?.raycast(from, _d, d - 2, G.STATIC);
      if (!hit || hit.userData?.type === 'ground') return 0; // terrain lips / bridges don't count
      this._occluded++;
      return 1;
    } catch {
      return 0;
    }
  }

  _makePanner(position, d) {
    const pn = this.ctx.createPanner();
    pn.panningModel = this.hrtf && d < 120 ? 'HRTF' : 'equalpower';
    pn.distanceModel = 'linear'; // our own attenuation curve is applied in the gain; the panner only places it
    pn.refDistance = 1;
    pn.maxDistance = 100000;
    pn.rolloffFactor = 0;
    setPannerPos(pn, position);
    return pn;
  }

  _makeOut(sp, vol, position) {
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
    if (!sp.flat && position && sp.d > 0.5) {
      const pn = this._makePanner(position, sp.d);
      node.connect(pn);
      node = pn;
    }
    return { input: g, output: node };
  }

  // ------------------------------------------------------------ one-shots
  play(name, opts = {}) {
    try {
      const pos = opts.position && Number.isFinite(opts.position.x) ? opts.position : null;
      if (pos && !opts.noSuppress) this.recent.push({ pos: pos.clone ? pos.clone() : pos, t: performance.now() });
      if (!this.ready) return;
      const vol = Number.isFinite(opts.volume) ? opts.volume : 1;
      const sp = this._spatial(name, pos, LOUD.has(name) || vol >= 1.2);
      const loud = vol * sp.gain;
      if (!(loud >= 0.01)) return;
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
        setTimeout(() => { try { v.output.disconnect(); } catch { /* */ } }, 200);
      }
      const { input, output } = this._makeOut(sp, vol, pos);
      output.connect(this.sfx);
      const t0 = now + sp.delay + 0.005;
      const pitch = (Number.isFinite(opts.pitch) ? opts.pitch : 1) * (1 + (Math.random() - 0.5) * 0.06); // avoids machine-gun effect
      const intensity = Number.isFinite(opts.intensity) ? opts.intensity : Math.max(0.4, Math.min(vol, 2.5));
      const dur = resolveOneShot(name)(this.ctx, input, t0, pitch, intensity, this.noise) ?? 1;
      const end = t0 + dur;
      this.voices.push({ gain: input, output, end, prio: loud });
      setTimeout(() => { try { output.disconnect(); } catch { /* */ } }, (end - now) * 1000 + 300);
      // dynamic mix: big booms duck the music/ambience
      if ((name === 'explosion' || name === 'sonic_boom' || name === 'crumble') && loud > 0.35) this.duck(Math.min(0.7, loud * 0.6), 1.2 + intensity * 0.4);
      else if (name === 'land_heavy' && loud > 0.6) this.duck(0.35, 0.8);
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
      bus: opts.bus ?? null, doppler: 1, occ: 0, _occT: 0, _lastPos: null, _vel: new THREE.Vector3(),
      setVolume: (v) => { if (Number.isFinite(v)) handle.volume = v; },
      setPitch: (p) => { if (Number.isFinite(p)) { handle.pitch = p; handle.inner?.setPitch(p * handle.doppler); } },
      setPosition: (p) => { handle.position = p; },
      stop: (fade = 0.15) => {
        if (!handle.alive) return;
        handle.alive = false;
        this.loops.delete(handle);
        if (handle.inner && this.ctx) {
          const t = this.ctx.currentTime;
          handle.out.input.gain.cancelScheduledValues(t);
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

  _startLoop(h) {
    if (!this.ctx || h.inner || !h.alive) return;
    const ctx = this.ctx;
    const g = ctx.createGain();
    g.gain.value = 0;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 20000;
    g.connect(lp);
    let out = lp;
    let pn = null;
    if (h.position && Number.isFinite(h.position.x)) {
      const d = this.game.camera ? this.game.camera.position.distanceTo(h.position) : 10;
      pn = this._makePanner(h.position, d);
      lp.connect(pn);
      out = pn;
    }
    out.connect(h.bus ?? this.sfx);
    h.out = { input: g, output: out, lp, pn };
    h.inner = resolveLoop(h.name)(ctx, g, this.noise);
    if (h.pitch !== 1) h.inner.setPitch(h.pitch);
    this._applyLoop(h, 0.03, 0);
  }

  _applyLoop(h, tc = 0.06, dt = 1 / 60) {
    const t = this.ctx.currentTime;
    const p = h.position && Number.isFinite(h.position.x) ? h.position : null;
    // occlusion is re-tested at most every ~0.3 s per loop
    let wantOcc = false;
    if (p && LOUD_LOOPS.has(h.name)) {
      h._occT -= dt;
      if (h._occT <= 0) {
        h._occT = 0.25 + Math.random() * 0.1;
        wantOcc = true;
      }
    }
    const sp = this._spatial(h.name, p, wantOcc);
    if (wantOcc) h.occ = sp.occ ?? 0;
    else if (h.occ) {
      sp.gain *= 1 - 0.55 * h.occ;
      sp.cutoff = Math.min(sp.cutoff, 900 + 4000 * (1 - h.occ));
    }
    const vol = h.volume * sp.gain;
    h.out.input.gain.setTargetAtTime(Number.isFinite(vol) ? vol : 0, t, tc);
    h.out.lp.frequency.setTargetAtTime(sp.cutoff, t, tc);
    if (h.out.pn && p) setPannerPos(h.out.pn, p);
    // Doppler: f' = f (c - v_listener·n) / (c - v_source·n), n = unit vector source -> listener
    if (p && dt > 0) {
      if (!h._lastPos) h._lastPos = p.clone();
      _v.copy(p).sub(h._lastPos).divideScalar(dt);
      if (_v.lengthSq() > 1e6) _v.set(0, 0, 0); // teleport
      h._vel.lerp(_v, 1 - Math.exp(-dt * 10));
      h._lastPos.copy(p);
      let f = 1;
      if (sp.d > 3) {
        _d.copy(this._lisPos).sub(p).divideScalar(sp.d);
        const vs = h._vel.dot(_d);
        const vl = this._lisVel.dot(_d);
        f = Math.min(1.8, Math.max(0.55, (SPEED_OF_SOUND - vl) / Math.max(SPEED_OF_SOUND - vs, 60)));
      }
      if (Number.isFinite(f) && Math.abs(f - h.doppler) > 0.004) {
        h.doppler += (f - h.doppler) * Math.min(1, dt * 12);
        h.inner.setPitch(h.pitch * h.doppler);
      }
    }
  }

  // ------------------------------------------------------------ ambience + music
  _startAmbience() {
    if (this._amb || !this.ctx) return;
    this._amb = { wind: this.loop('wind', { volume: 0.12, bus: this.amb }), traffic: this.loop('traffic', { volume: 0.35, bus: this.amb }) };
    for (const h of Object.values(this._amb)) this.loops.delete(h); // managed separately
    try {
      this.music.start();
    } catch {
      /* */
    }
  }

  _onFootstep(e) {
    if (!e?.position || !this.ready) return;
    const w = Math.max(0.5, Math.min(e.weight ?? 1, 20));
    const sp = e.speed ?? 3;
    const surface = e.surface ?? 'ground';
    const base = Math.min(1, sp / 10);
    const pos = e.position;
    const hero = e.hero;
    if (w >= 4) {
      // giant: heavy footfalls. A power with its own stride sounds (Titan's sprint stomps use `stepDist`) keeps
      // those while running; we then only add the surface layer.
      const ownSteps = typeof hero?.powerSet?.stepDist === 'number' && sp > 3;
      if (!ownSteps) this.play('step_heavy', { position: pos, volume: 0.35 + base * 0.35, intensity: Math.min(4, w / 4), noSuppress: true });
      if (surface === 'water' || surface === 'debris') this.play('step_' + surface, { position: pos, volume: 0.6, intensity: 2.5, pitch: 0.6, noSuppress: true });
      return;
    }
    const vol = (0.18 + base * 0.32) * (sp > 40 ? 0.6 : 1); // a speedster's patter is lighter per step
    const pitch = (1 / Math.pow(w, 0.25)) * (e.foot ? 1.04 : 0.97);
    this.play('step_' + surface, { position: pos, volume: vol, intensity: w, pitch, noSuppress: true });
  }

  _onDamage(d) {
    if (!d || !d.center || d.silent) return;
    const nowMs = performance.now();
    const p = d.power ?? 100;
    if (d.fromHero && p >= 300) this._lastAction = this.game.time;
    // skip if the power already played a positioned sound here
    this.recent = this.recent.filter((r) => nowMs - r.t < 150);
    const near = (d.radius ?? 2) + 6;
    for (const r of this.recent) if (r.pos.distanceTo?.(d.center) < near) return;
    // throttle: beams call damage every frame
    this.autoBudget = Math.min(10, this.autoBudget + (nowMs - this._lastAuto) / 80);
    this._lastAuto = nowMs;
    const cost = p < 400 ? 3 : 1;
    if (this.autoBudget < cost) return;
    this.autoBudget -= cost;
    const kind = d.kind ?? 'blunt';
    const k = Math.min(3, Math.max(0.4, Math.log10(Math.max(p, 10)) - 1.5));
    const vol = Math.min(1.6, 0.35 + k * 0.4);
    const o = { position: d.center, volume: vol, intensity: k, noSuppress: true };
    if (kind === 'electric') this.play('zap', o);
    else if (kind === 'ice') this.play('glass', { ...o, volume: vol * 0.7, pitch: 1.2 });
    else if (kind === 'explosive' || (kind === 'fire' && p > 2000) || p >= 8000) this.play('explosion', { ...o, pitch: p > 30000 ? 0.7 : 1 });
    else if (p >= 1200) this.play('smash', o);
    else if (kind === 'fire' || kind === 'energy') this.play('repulsor', { ...o, volume: vol * 0.5, pitch: 0.6 });
    else this.play('punch', o);
  }

  // ------------------------------------------------------------ adaptive music state
  _evalMusic(force = false) {
    if (!this.music) return;
    const g = this.game;
    const hero = g.hero;
    const now = g.time;
    let want = 'explore';
    let boss = false;
    let enemies = 0;
    if (hero) {
      try {
        const list = g.npcs?.findTargets?.(hero.position, 120) ?? [];
        for (const t of list) {
          const dd = t.position ? t.position.distanceTo(hero.position) : 999;
          if (t.kind === 'boss' && dd < 120) boss = true;
          if (dd < 55) enemies++;
        }
      } catch {
        /* npc system optional */
      }
      const speed = hero.velocity.length();
      if (now - this._lastUlt < 12 || boss) want = 'epic';
      else if (enemies > 0 || now - this._lastHurt < 6 || now - this._lastAction < 3) want = 'combat';
      else if (hero.flying || speed > 35) want = 'flight';
    }
    // hysteresis: go up immediately, come down only after the calmer state held for a while
    const rank = { explore: 0, flight: 1, combat: 2, epic: 3 };
    if (want !== this._wantState) {
      this._wantState = want;
      this._stateSince = now;
    }
    const cur = this.music.pending ?? this.music.state;
    const hold = rank[want] > rank[cur] || force ? 0 : rank[cur] >= 2 ? 4 : 1.5;
    if (want !== cur && now - this._stateSince >= hold) this.music.setState(want);
    this.enemiesNear = enemies;
  }

  /** Reverb wetness from the surroundings: raycast left/right/forward/up from the listener. */
  _evalEnvironment() {
    const cam = this.game.camera;
    const phys = this.game.physics;
    if (!cam || !phys) return;
    cam.getWorldDirection(_fwd);
    _right.set(-_fwd.z, 0, _fwd.x);
    if (_right.lengthSq() < 1e-6) _right.set(1, 0, 0);
    _right.normalize();
    const R = 70;
    let encl = 0;
    try {
      for (const sgn of [1, -1]) {
        _d.copy(_right).multiplyScalar(sgn);
        const h = phys.raycast(cam.position, _d, R, G.STATIC);
        if (h && h.userData?.type !== 'ground') encl += 0.5 * (1 - h.distance / R) + 0.2;
      }
      _d.set(_fwd.x, 0, _fwd.z);
      if (_d.lengthSq() > 1e-4) {
        _d.normalize();
        const h = phys.raycast(cam.position, _d, R, G.STATIC);
        if (h && h.userData?.type !== 'ground') encl += 0.25 * (1 - h.distance / R);
      }
      _d.set(0, 1, 0);
      if (phys.raycast(cam.position, _d, 60, G.STATIC)) encl += 0.25; // under a bridge / overhang
    } catch {
      /* */
    }
    const open = Math.min(1, Math.max(0, cam.position.y) / 150);
    const wet = Math.min(0.7, 0.05 + 0.5 * Math.min(encl, 1.2)) * (1 - 0.6 * open);
    this.reverbWet = wet;
    this.reverbSend.gain.setTargetAtTime(wet, this.ctx.currentTime, 0.6);
  }

  _updateListener(dt) {
    const cam = this.game.camera;
    const L = this.ctx.listener;
    if (!cam || !L) return;
    const p = cam.position;
    if (dt > 0) {
      _v.copy(p).sub(this._lisPos).divideScalar(dt);
      if (_v.lengthSq() > 1e6) _v.set(0, 0, 0);
      this._lisVel.lerp(_v, 1 - Math.exp(-dt * 10));
    }
    this._lisPos.copy(p);
    cam.getWorldDirection(_fwd);
    _up.set(0, 1, 0).applyQuaternion(cam.quaternion);
    if (L.positionX) {
      const t = this.ctx.currentTime;
      const set = (param, v) => param.setTargetAtTime(v, t, 0.015);
      set(L.positionX, p.x);
      set(L.positionY, p.y);
      set(L.positionZ, p.z);
      set(L.forwardX, _fwd.x);
      set(L.forwardY, _fwd.y);
      set(L.forwardZ, _fwd.z);
      set(L.upX, _up.x);
      set(L.upY, _up.y);
      set(L.upZ, _up.z);
    } else {
      L.setPosition?.(p.x, p.y, p.z);
      L.setOrientation?.(_fwd.x, _fwd.y, _fwd.z, _up.x, _up.y, _up.z);
    }
  }

  // ------------------------------------------------------------ per-frame
  update(dt) {
    if (!this.ready) return;
    this._rayBudget = 6;
    this._occluded = 0;
    const ldt = this.game.paused ? 0 : dt;
    this._updateListener(ldt);
    for (const h of this.loops) {
      if (!h.inner) this._startLoop(h);
      else this._applyLoop(h, 0.06, ldt);
    }
    const t = this.ctx.currentTime;
    const paused = this.game.paused;
    if (this._amb) {
      const hero = this.game.hero;
      const speed = hero ? hero.velocity.length() : 0;
      const alt = hero ? Math.max(0, hero.position.y) : 120;
      const k = Math.min(1, speed / 90 + alt / 400);
      this._amb.wind.out?.input.gain.setTargetAtTime((0.1 + k * 0.9) * (paused ? 0.3 : 1), t, 0.3);
      this._amb.wind.inner?.setPitch(0.8 + k * 1.6);
      this._amb.traffic.out?.input.gain.setTargetAtTime(0.35 * (1 - Math.min(1, alt / 250)) * (paused ? 0.3 : 1), t, 0.5);
    }
    this._envT -= dt;
    if (this._envT <= 0) {
      this._envT = 0.4;
      this._evalEnvironment();
    }
    this._musicT -= dt;
    if (this._musicT <= 0) {
      this._musicT = 0.5;
      this._evalMusic();
      if (this._pausedWas !== paused) {
        this._pausedWas = paused;
        this.musicGain.gain.setTargetAtTime(this.musicVolume * (paused ? 0.5 : 1), t, 0.3);
      }
    }
    this.music?.update();
  }

  /** Test/debug snapshot. */
  debug() {
    const nums = [];
    if (this.ctx) {
      nums.push(this.master.gain.value, this.reverbSend.gain.value, this.duckGain.gain.value, this.musicGain.gain.value);
      for (const h of this.loops) if (h.out) nums.push(h.out.input.gain.value, h.out.lp.frequency.value, h.doppler);
      for (const l of Object.values(this.music?.layer ?? {})) nums.push(l.gain.value);
    }
    return {
      state: this.ctx?.state ?? 'none',
      voices: this.voices.length,
      loops: this.loops.size,
      reverbWet: +this.reverbWet.toFixed(3),
      music: this.music ? { state: this.music.state, pending: this.music.pending, step: this.music.step } : null,
      duck: this.duckGain ? +this.duckGain.gain.value.toFixed(3) : null,
      hrtf: !!this.hrtf,
      nan: nums.some((n) => !Number.isFinite(n)),
    };
  }
}

const LOUD_LOOPS = new Set(['beam', 'thruster', 'freeze', 'missile', 'laser', 'jet', 'engine', 'boost', 'heat', 'heat_vision']);

function setPannerPos(pn, p) {
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return;
  if (pn.positionX) {
    if (!pn._placed) {
      // first placement: jump there (a ramp would sweep in from the origin)
      pn.positionX.value = p.x;
      pn.positionY.value = p.y;
      pn.positionZ.value = p.z;
      pn._placed = true;
      return;
    }
    const t = pn.context.currentTime;
    pn.positionX.setTargetAtTime(p.x, t, 0.015);
    pn.positionY.setTargetAtTime(p.y, t, 0.015);
    pn.positionZ.setTargetAtTime(p.z, t, 0.015);
  } else pn.setPosition?.(p.x, p.y, p.z);
}

/**
 * Procedural city/room impulse response: a pre-delay, a cluster of early "façade slap" reflections, then an
 * exponentially decaying noise tail whose high end darkens over time. Stereo channels are decorrelated.
 */
function makeImpulse(ctx, seconds, channels) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(channels, len, rate);
  const pre = Math.floor(rate * 0.012);
  for (let c = 0; c < channels; c++) {
    const d = buf.getChannelData(c);
    let lp = 0;
    for (let i = pre; i < len; i++) {
      const k = i / len;
      const env = Math.pow(1 - k, 2.2) * Math.exp(-(i / rate) * 2.2);
      const damp = 0.85 - 0.75 * k; // one-pole coefficient: brighter early, darker late
      lp += (Math.random() * 2 - 1 - lp) * damp;
      d[i] = lp * env * 0.5;
    }
    for (let r = 0; r < 9; r++) {
      const at = pre + Math.floor(rate * (0.008 + Math.random() * 0.09));
      if (at < len) d[at] += (Math.random() < 0.5 ? -1 : 1) * (0.6 - r * 0.05);
    }
  }
  return buf;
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

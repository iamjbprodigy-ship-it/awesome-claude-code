import * as THREE from 'three';
import { makeNoise, makeImpulse, resolveOneShot, resolveLoop, REACH, DELAYED } from './synth.js';
import { Music } from './Music.js';
import { loadSettings } from '../ui/settings.js';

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
 *   audio.setMusicVolume(v) / audio.musicVolume      music level 0..1 under the master (default 0.42)
 *   audio.music                                      adaptive score (Music.js), null until unlocked
 *   audio.haptic(pattern, minGapMs?)                 navigator.vibrate pulse, respects the Haptics setting
 *
 * 3D: positioned sounds run through a PannerNode (inverse distance rolloff, HRTF on high quality) with the
 * AudioListener following the camera; air absorption low-pass and speed-of-sound delay on top. Doppler:
 * pitch shifts with the source/listener closing speed (loops measure their live position's velocity;
 * one-shots may pass opts.velocity, sounds at the hero move with the hero). Every positioned voice also
 * feeds a convolution-reverb send (generated IR) + slapback echo whose level follows how enclosed the
 * listener is by buildings (big among towers, dry up high / in the open). Farther voices are wetter.
 *
 * Sound names: punch, smash, explosion, crumble, glass, whoosh, sonic_boom, beam (loop), freeze (loop), zap,
 *   thruster (loop), missile, repulsor, roar, land_heavy, wind (loop), ui_click, ui_select, traffic (loop).
 *   Unknown names fall back to a soft blip (one-shot) / hum (loop) — never throws.
 *
 * Automatic sounds (callers don't need to do these):
 *   `damage` events → impact sound scaled by power/kind, unless a positioned play() happened near it within 120 ms
 *   `building:collapsed` → long crumble rumble · `hero:land` with speed > 12 → land_heavy · `hero:fly` → whoosh
 *   city ambience (wind + distant traffic), wind rises with hero speed/altitude.
 *   haptics: hard landings, heavy hero hits, nearby building collapses (hero damage pulses live in the HUD).
 */
const MAX_VOICES = 24;
const SOUND_SPEED = 343;
const DOPPLER = 1.3; // exaggeration (arcade feel)
const ROLLOFF = 1.5;
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3();
const finite = (x, d = 0) => (Number.isFinite(x) ? x : d);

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
    this.musicVolume = 0.42;
    this.music = null;
    this.enclosure = 0; // 0 open sky .. 1 deep street canyon
    this.listenerPos = new THREE.Vector3();
    this.listenerVel = new THREE.Vector3();
    this._lpPrev = new THREE.Vector3();
    this._lpInit = false;
    this._encT = 0;
    this._hapticLast = 0;

    const gesture = () => this.unlock();
    for (const ev of ['touchstart', 'pointerdown', 'keydown', 'mousedown']) addEventListener(ev, gesture, { capture: true, passive: true });

    document.addEventListener('visibilitychange', () => {
      if (!this.ctx) return;
      if (document.hidden) this.ctx.suspend().catch(() => {});
      else if (this._unlocked) this.ctx.resume().catch(() => {});
    });

    const ev = game.events;
    ev.on('damage', (d) => this._onDamage(d));
    ev.on('building:collapsed', ({ building, position } = {}) => {
      const p = buildingPos(building) ?? (position?.isVector3 ? position : null);
      this.play('crumble', { position: p, volume: 1.4, intensity: 2.5 });
      this.play('smash', { position: p, volume: 1.0, intensity: 2, pitch: 0.7 });
      const cam = game.camera?.position;
      const d = p && cam ? p.distanceTo(cam) : 0;
      if (d < 260) this.haptic(d < 90 ? [45, 35, 90, 40, 50] : [30, 40, 50], 400);
    });
    ev.on('hero:land', ({ speed } = {}) => {
      if (speed > 14) this.haptic(Math.round(Math.min(12 + speed * 0.9, 70)), 150);
      if (speed > 12) {
        const k = Math.min(speed / 30, 2.5);
        this.play('land_heavy', { position: game.hero?.position, volume: Math.min(0.4 + k * 0.4, 1.5), intensity: k, pitch: 1 / Math.sqrt(game.hero?.scale ?? 1) });
      }
    });
    ev.on('damage', (d) => {
      // a meaty pulse when the hero lands a heavy blow
      if (d && d.fromHero && d.power >= 2500 && !d.silent) this.haptic(Math.round(Math.min(8 + Math.log10(d.power) * 5, 32)), 90);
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

    const q = this.game.quality ?? 'high';
    this.panningModel = q === 'high' ? 'HRTF' : 'equalpower';
    // ---- reverb send bus: high-pass -> convolver (generated IR) -> wet gain; plus a building slapback echo
    try {
      this.reverbIn = ctx.createGain();
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 220;
      this.reverbIn.connect(hp);
      if (ctx.createConvolver) {
        const conv = ctx.createConvolver();
        conv.buffer = makeImpulse(ctx, q === 'low' ? 1.1 : q === 'medium' ? 1.8 : 2.6, 3.2, q === 'low' ? 3 : 7);
        this.reverbWet = ctx.createGain();
        this.reverbWet.gain.value = 0.25;
        hp.connect(conv).connect(this.reverbWet).connect(this.master);
      }
      if (ctx.createDelay) {
        this.echo = ctx.createDelay(1);
        this.echo.delayTime.value = 0.18;
        this.echoFb = ctx.createGain();
        this.echoFb.gain.value = 0.22;
        const elp = ctx.createBiquadFilter();
        elp.type = 'lowpass';
        elp.frequency.value = 2500;
        this.echoOut = ctx.createGain();
        this.echoOut.gain.value = 0;
        hp.connect(this.echo).connect(elp).connect(this.echoOut).connect(this.master);
        elp.connect(this.echoFb).connect(this.echo);
      }
    } catch {
      this.reverbIn = null;
    }
    // ---- listener defaults
    const L = ctx.listener;
    if (L && !L.positionX && L.setPosition) L.setPosition(0, 0, 0);
    // ---- adaptive music
    try {
      this.music = new Music(this, this.master);
      this.music.setVolume(this.musicVolume);
    } catch (e) {
      this.music = null;
      if (import.meta.env?.DEV) console.warn('music init failed', e);
    }
  }

  setMusicVolume(v) {
    this.musicVolume = Math.max(0, Math.min(1, v));
    this.music?.setVolume(this.musicVolume);
  }

  /** navigator.vibrate pulse (throttled). Respects the UI Haptics setting; silent where unsupported. */
  haptic(pattern, minGapMs = 80) {
    try {
      const now = performance.now();
      if (now - this._hapticLast < minGapMs) return;
      const ui = this.game.ui;
      const enabled = ui?.settings ? ui.settings.haptics !== false : (this._hapticSetting ??= loadSettings().haptics !== false);
      if (!enabled || typeof navigator === 'undefined' || !navigator.vibrate) return;
      if (this.game.paused) return;
      this._hapticLast = now;
      navigator.vibrate(pattern);
    } catch {
      /* not allowed (no user activation yet) */
    }
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.05);
  }

  get ready() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  // ------------------------------------------------------------ spatial
  /** -> { gain, pan, cutoff, delay, d, ref, flat } for a world position (flat = 2D/UI, no position). */
  _spatial(name, position) {
    if (!position || REACH[name] === Infinity) return { gain: 1, pan: 0, cutoff: 20000, delay: 0, d: 0, ref: 1, flat: true };
    const cam = this.game.camera;
    if (!cam) return { gain: 1, pan: 0, cutoff: 20000, delay: 0, d: 0, ref: 1, flat: true };
    const reach = REACH[name] ?? 150;
    const lp = cam.position;
    const d = finite(Math.hypot(position.x - lp.x, position.y - lp.y, position.z - lp.z));
    const ref = reach * 0.08 + 4;
    // same inverse-distance law the PannerNode applies (kept here for culling / voice priority / fallback)
    const gain = ref / (ref + ROLLOFF * (Math.max(d, ref) - ref));
    _v.set(position.x, position.y, position.z).applyMatrix4(cam.matrixWorldInverse);
    const lateral = Math.hypot(_v.x, _v.z) || 1;
    const pan = finite(Math.max(-1, Math.min(1, _v.x / lateral)) * 0.75 * Math.min(1, d / 4));
    const cutoff = Math.max(500, 18000 * Math.exp(-d / (reach * 0.6)));
    const delay = DELAYED.has(name) && d > 40 ? Math.min(d / SOUND_SPEED, 2.5) : 0;
    return { gain, pan, cutoff, delay, d, ref, reach, flat: false };
  }

  /** Doppler pitch factor for a source at `pos` moving at `vel` (null = static) vs the moving listener. */
  _doppler(pos, vel) {
    const L = this.listenerPos;
    _n.set(pos.x - L.x, pos.y - L.y, pos.z - L.z);
    const d = _n.length();
    if (d < 1.5) return 1;
    _n.divideScalar(d);
    const vl = this.listenerVel.dot(_n); // listener moving toward source -> +
    const vs = vel ? vel.x * _n.x + vel.y * _n.y + vel.z * _n.z : 0; // source moving away -> +
    const f = (SOUND_SPEED + 0.8 * vl) / Math.max(60, SOUND_SPEED + DOPPLER * vs);
    return Math.max(0.65, Math.min(1.5, finite(f, 1)));
  }

  _setPannerPos(p, v, t, tc) {
    if (p.positionX) {
      if (tc) {
        p.positionX.setTargetAtTime(finite(v.x), t, tc);
        p.positionY.setTargetAtTime(finite(v.y), t, tc);
        p.positionZ.setTargetAtTime(finite(v.z), t, tc);
      } else {
        p.positionX.value = finite(v.x);
        p.positionY.value = finite(v.y);
        p.positionZ.value = finite(v.z);
      }
    } else p.setPosition?.(finite(v.x), finite(v.y), finite(v.z));
  }

  _makePanner(sp, position) {
    const ctx = this.ctx;
    if (!position || sp.flat || !ctx.createPanner) return null;
    const p = ctx.createPanner();
    p.panningModel = this.panningModel ?? 'equalpower';
    p.distanceModel = 'inverse';
    p.refDistance = sp.ref;
    p.rolloffFactor = ROLLOFF;
    p.maxDistance = 10000;
    this._setPannerPos(p, position, 0, 0);
    return p;
  }

  /** Reverb send level: farther = wetter (distance cue); scaled so distant sounds keep some tail. */
  _sendLevel(sp) {
    if (sp.flat || !this.reverbIn) return 0;
    const far = Math.min(1, sp.d / ((sp.reach ?? 150) * 0.5));
    return (0.12 + 0.5 * far) * Math.sqrt(sp.gain);
  }

  _makeOut(sp, vol, position) {
    const ctx = this.ctx;
    const g = ctx.createGain();
    const panner = this._makePanner(sp, position);
    g.gain.value = vol * (panner ? 1 : sp.gain);
    let node = g;
    if (sp.cutoff < 17000) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = sp.cutoff;
      node.connect(lp);
      node = lp;
    }
    let send = null;
    const sl = this._sendLevel(sp);
    if (sl > 0.005) {
      send = ctx.createGain();
      send.gain.value = sl;
      node.connect(send).connect(this.reverbIn);
    }
    if (panner) {
      node.connect(panner);
      node = panner;
    } else if (sp.pan && ctx.createStereoPanner) {
      const pn = ctx.createStereoPanner();
      pn.pan.value = sp.pan;
      node.connect(pn);
      node = pn;
    }
    return { input: g, output: node, send };
  }

  // ------------------------------------------------------------ one-shots
  /** opts.velocity (Vector3, m/s) optional: source velocity for Doppler. */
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
        setTimeout(() => {
          try {
            v.output.disconnect();
            v.send?.disconnect();
          } catch { /* */ }
        }, 200);
      }
      const { input, output, send } = this._makeOut(sp, vol, opts.position);
      output.connect(this.sfx);
      const t0 = now + sp.delay + 0.005;
      let pitch = (opts.pitch ?? 1) * (1 + (Math.random() - 0.5) * 0.06); // tiny variation, avoids machine-gun effect
      if (!sp.flat) {
        let vel = opts.velocity ?? null;
        const hero = this.game.hero;
        if (!vel && hero) {
          const p = opts.position;
          const r = 4 * (hero.scale ?? 1);
          const dx = p.x - hero.position.x, dy = p.y - hero.position.y, dz = p.z - hero.position.z;
          if (dx * dx + dy * dy + dz * dz < r * r) vel = hero.velocity; // emitted by the hero: moves with it
        }
        pitch *= this._doppler(opts.position, vel);
      }
      const intensity = opts.intensity ?? Math.max(0.4, Math.min(vol, 2.5));
      const dur = resolveOneShot(name)(this.ctx, input, t0, pitch, intensity, this.noise) ?? 1;
      const end = t0 + dur;
      this.voices.push({ gain: input, output, send, end, prio: loud });
      setTimeout(() => {
        try {
          output.disconnect();
          send?.disconnect();
        } catch { /* */ }
      }, (end - now) * 1000 + 300 + (send ? 2600 : 0));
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
      doppler: 1, _applied: 1, _prev: null, _vel: null,
      setVolume: (v) => { handle.volume = v; },
      setPitch: (p) => {
        handle.pitch = p;
        handle._applied = handle.doppler;
        try { handle.inner?.setPitch(p * handle.doppler); } catch { /* */ }
      },
      setPosition: (p) => { handle.position = p; },
      stop: (fade = 0.15) => {
        if (!handle.alive) return;
        handle.alive = false;
        this.loops.delete(handle);
        if (handle.inner && this.ctx) {
          const t = this.ctx.currentTime;
          handle.out.input.gain.setTargetAtTime(0, t, fade / 3);
          try { handle.inner.stop(t + fade + 0.1); } catch { /* */ }
          setTimeout(() => {
            try {
              handle.out.output.disconnect();
              handle.out.send?.disconnect();
            } catch { /* */ }
          }, (fade + 0.3) * 1000);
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
    g.connect(lp);
    const sp = this._spatial(h.name, h.position);
    const panner = this._makePanner(sp, h.position);
    let send = null;
    if (!sp.flat && this.reverbIn) {
      send = ctx.createGain();
      send.gain.value = 0;
      lp.connect(send).connect(this.reverbIn);
    }
    const pn = panner ?? (ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain());
    lp.connect(pn).connect(bus ?? h.bus ?? this.sfx);
    h.out = { input: g, output: pn, lp, pn, panner, send };
    h.inner = resolveLoop(h.name)(ctx, g, this.noise);
    if (h.pitch !== 1) h.inner.setPitch(h.pitch);
    this._applyLoop(h, 0, 0.03);
  }

  _applyLoop(h, dt = 0, tc = 0.06) {
    const sp = this._spatial(h.name, h.position);
    const t = this.ctx.currentTime;
    const o = h.out;
    const panned = o.panner && !sp.flat;
    o.input.gain.setTargetAtTime(h.volume * (panned ? 1 : sp.gain), t, tc);
    o.lp.frequency.setTargetAtTime(sp.cutoff, t, tc);
    if (panned) this._setPannerPos(o.panner, h.position, t, 0.03);
    else if (o.pn.pan) o.pn.pan.setTargetAtTime(sp.pan, t, tc);
    if (o.send) o.send.gain.setTargetAtTime(this._sendLevel(sp), t, 0.2);
    // Doppler from the live position's measured velocity
    const p = h.position;
    if (p && !sp.flat && dt > 0) {
      if (!h._prev) {
        h._prev = new THREE.Vector3(p.x, p.y, p.z);
        h._vel = new THREE.Vector3();
      } else {
        _v.set(p.x - h._prev.x, p.y - h._prev.y, p.z - h._prev.z).divideScalar(dt);
        if (_v.lengthSq() < 400 * 400) h._vel.lerp(_v, 1 - Math.exp(-dt * 10));
        h._prev.set(p.x, p.y, p.z);
      }
      const f = this._doppler(p, h._vel);
      h.doppler += (f - h.doppler) * (1 - Math.exp(-dt * 8));
      if (Math.abs(h.doppler - h._applied) > 0.004 && h.inner) {
        h._applied = h.doppler;
        h.inner.setPitch(h.pitch * h.doppler);
      }
    }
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

  // ------------------------------------------------------------ listener / environment
  _updateListener(dt) {
    const cam = this.game.camera;
    if (!cam) return;
    const p = cam.position;
    if (!this._lpInit || !(dt > 0)) {
      this._lpPrev.copy(p);
      this.listenerVel.set(0, 0, 0);
      this._lpInit = true;
    } else {
      _v.copy(p).sub(this._lpPrev).divideScalar(dt);
      if (_v.lengthSq() > 250 * 250) _v.set(0, 0, 0); // camera snap / respawn: not real motion
      this.listenerVel.lerp(_v, 1 - Math.exp(-dt * 10));
      this._lpPrev.copy(p);
    }
    this.listenerPos.copy(p);
    const L = this.ctx.listener;
    if (!L) return;
    _fwd.set(0, 0, -1).applyQuaternion(cam.quaternion);
    _up.set(0, 1, 0).applyQuaternion(cam.quaternion);
    const t = this.ctx.currentTime;
    if (L.positionX) {
      const tc = 0.015;
      L.positionX.setTargetAtTime(finite(p.x), t, tc);
      L.positionY.setTargetAtTime(finite(p.y), t, tc);
      L.positionZ.setTargetAtTime(finite(p.z), t, tc);
      L.forwardX.setTargetAtTime(finite(_fwd.x), t, tc);
      L.forwardY.setTargetAtTime(finite(_fwd.y), t, tc);
      L.forwardZ.setTargetAtTime(finite(_fwd.z, -1), t, tc);
      L.upX.setTargetAtTime(finite(_up.x), t, tc);
      L.upY.setTargetAtTime(finite(_up.y, 1), t, tc);
      L.upZ.setTargetAtTime(finite(_up.z), t, tc);
    } else {
      L.setPosition?.(finite(p.x), finite(p.y), finite(p.z));
      L.setOrientation?.(finite(_fwd.x), finite(_fwd.y), finite(_fwd.z, -1), finite(_up.x), finite(_up.y, 1), finite(_up.z));
    }
  }

  /** How boxed-in the listener is by buildings (0 open .. 1 street canyon) + distance to the nearest face. */
  _scanEnclosure() {
    const L = this.listenerPos;
    const R = 90;
    let sum = 0;
    let near = 1e9;
    const list = this.game.destruction?.buildings;
    if (list?.length) {
      for (const b of list) {
        if (b.state === 'destroyed' || !b.pos) continue;
        const dist = Math.hypot(b.pos.x - L.x, b.pos.z - L.z) - Math.max(b.w, b.d) * 0.5;
        if (dist > R) continue;
        const above = b.pos.y + b.h - L.y;
        if (above <= 0) continue;
        sum += Math.min(1, above / 30) * (1 - Math.max(0, dist) / R);
        if (dist < near) near = dist;
      }
    } else {
      for (const b of this.game.world?.buildings ?? []) {
        if (!b.position || !b.size) continue;
        const dist = Math.hypot(b.position.x - L.x, b.position.z - L.z) - Math.max(b.size.x, b.size.z) * 0.5;
        if (dist > R) continue;
        const above = b.size.y - L.y;
        if (above <= 0) continue;
        sum += Math.min(1, above / 30) * (1 - Math.max(0, dist) / R);
        if (dist < near) near = dist;
      }
    }
    this.enclosure = Math.min(1, sum / 5);
    this.nearestWall = near;
    const t = this.ctx.currentTime;
    const e = this.enclosure;
    this.reverbWet?.gain.setTargetAtTime(0.1 + 0.6 * e, t, 0.8);
    if (this.echo) {
      this.echoOut.gain.setTargetAtTime(e * (near < 60 ? 0.32 : 0.16), t, 0.8);
      this.echo.delayTime.setTargetAtTime(Math.max(0.05, Math.min(0.42, (2 * Math.max(near, 6)) / SOUND_SPEED)), t, 0.5);
    }
  }

  // ------------------------------------------------------------ per-frame
  update(dt = 1 / 60) {
    if (!this.ready) return;
    try {
      this._updateListener(dt);
      this._encT -= dt;
      if (this._encT <= 0) {
        this._encT = 0.4;
        this._scanEnclosure();
      }
    } catch (e) {
      if (import.meta.env?.DEV) console.warn('audio listener', e);
    }
    for (const h of this.loops) {
      if (!h.inner) this._startLoop(h);
      else this._applyLoop(h, dt);
    }
    const paused = this.game.paused;
    if (this._amb) {
      const hero = this.game.hero;
      const speed = hero ? hero.velocity.length() : 0;
      const alt = hero ? Math.max(0, hero.position.y) : 120;
      const t = Math.min(1, speed / 90 + alt / 400);
      this._amb.wind.out?.input.gain.setTargetAtTime((0.1 + t * 0.9) * (paused ? 0.3 : 1), this.ctx.currentTime, 0.3);
      this._amb.wind.inner?.setPitch(0.8 + t * 1.6);
      this._amb.traffic.out?.input.gain.setTargetAtTime((0.35 * (1 - Math.min(1, alt / 250))) * (paused ? 0.3 : 1), this.ctx.currentTime, 0.5);
    }
    if (this.music) {
      try {
        if (!!paused !== this._musicPaused) {
          this._musicPaused = !!paused;
          this.music.setVolume(this.musicVolume * (paused ? 0.45 : 1));
        }
        this.music.update(dt);
      } catch (e) {
        if (import.meta.env?.DEV) console.warn('music', e);
      }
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

/**
 * Procedural sound recipes (WebAudio only, no asset files).
 *
 * One-shot recipe signature:  (ctx, out, t0, pitch, intensity, noise) => durationSeconds
 *   out        AudioNode to connect into (already spatialised by the caller)
 *   t0         ctx time to start at
 *   pitch      playback-rate style multiplier (1 = normal)
 *   intensity  0.3..3 — how "big" the event is (bigger = longer tails, more grains)
 * Loop recipe signature:      (ctx, out, noise) => { setPitch(p), stop(t) }
 */

// ---------------------------------------------------------------- helpers
export function makeNoise(ctx) {
  const len = ctx.sampleRate * 2;
  const mk = () => ctx.createBuffer(1, len, ctx.sampleRate);
  const white = mk();
  const brown = mk();
  const pink = mk();
  const w = white.getChannelData(0);
  const b = brown.getChannelData(0);
  const p = pink.getChannelData(0);
  let last = 0;
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < len; i++) {
    const r = Math.random() * 2 - 1;
    w[i] = r;
    last = (last + 0.02 * r) / 1.02;
    b[i] = last * 3.5;
    b0 = 0.99765 * b0 + r * 0.099046;
    b1 = 0.963 * b1 + r * 0.2965164;
    b2 = 0.57 * b2 + r * 1.0526913;
    p[i] = (b0 + b1 + b2 + r * 0.1848) * 0.18;
  }
  return { white, brown, pink };
}

function noise(ctx, noiseBufs, type, t0, dur, loop = false) {
  const s = ctx.createBufferSource();
  s.buffer = noiseBufs[type];
  s.loop = true;
  const off = Math.random() * 1.5;
  s.start(t0, off);
  if (!loop) s.stop(t0 + dur + 0.05);
  return s;
}

function osc(ctx, type, freq, t0, dur) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, t0);
  o.start(t0);
  if (dur != null) o.stop(t0 + dur + 0.05);
  return o;
}

function filt(ctx, type, freq, q = 0.7) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  return f;
}

/** Gain with attack/exponential decay envelope. */
function envGain(ctx, t0, peak, attack, decay) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(peak, t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + decay);
  return g;
}

function chain(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return nodes[nodes.length - 1];
}

let _curve = null;
function drive(ctx, amount = 3) {
  const ws = ctx.createWaveShaper();
  if (!_curve) {
    _curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) {
      const x = (i / 1023) * 2 - 1;
      _curve[i] = Math.tanh(x * amount);
    }
  }
  ws.curve = _curve;
  return ws;
}

const rand = (a, b) => a + Math.random() * (b - a);

// ---------------------------------------------------------------- one-shots
export const ONE_SHOTS = {
  punch(ctx, out, t, p, k, N) {
    const body = osc(ctx, 'sine', 140 * p, t, 0.25);
    body.frequency.exponentialRampToValueAtTime(45 * p, t + 0.12);
    chain(body, drive(ctx, 2), envGain(ctx, t, 1.6, 0.003, 0.18), out);
    const slap = noise(ctx, N, 'white', t, 0.1);
    chain(slap, filt(ctx, 'lowpass', 2200 * p, 0.8), envGain(ctx, t, 1.0 * Math.min(k, 1.5), 0.001, 0.06), out);
    return 0.3;
  },

  smash(ctx, out, t, p, k, N) {
    const len = 0.5 + 0.3 * k;
    const sub = osc(ctx, 'sine', 90 * p, t, len);
    sub.frequency.exponentialRampToValueAtTime(28, t + len * 0.8);
    chain(sub, envGain(ctx, t, 1, 0.004, len), out);
    const rumble = noise(ctx, N, 'brown', t, len + 0.3);
    chain(rumble, filt(ctx, 'lowpass', 700 * p), envGain(ctx, t, 0.9, 0.005, len + 0.2), out);
    const crack = noise(ctx, N, 'white', t, 0.12);
    chain(crack, filt(ctx, 'highpass', 1800), envGain(ctx, t, 0.45, 0.001, 0.09), out);
    return len + 0.4;
  },

  explosion(ctx, out, t, p, k, N) {
    const len = 1.4 + 0.8 * k;
    const crack = noise(ctx, N, 'white', t, 0.1);
    chain(crack, filt(ctx, 'highpass', 1200), envGain(ctx, t, 0.7, 0.001, 0.07), out);
    const body = noise(ctx, N, 'brown', t, len);
    const lp = filt(ctx, 'lowpass', 2400 * p, 0.9);
    lp.frequency.setValueAtTime(2400 * p, t);
    lp.frequency.exponentialRampToValueAtTime(140, t + len * 0.8);
    chain(body, drive(ctx, 2.5), lp, envGain(ctx, t, 1.2, 0.01, len), out);
    const sub = osc(ctx, 'sine', 62 * p, t, len);
    sub.frequency.exponentialRampToValueAtTime(22, t + len * 0.7);
    chain(sub, envGain(ctx, t, 1, 0.01, len * 0.8), out);
    // debris patter after the blast
    ONE_SHOTS._grains(ctx, out, t + 0.25, p, Math.round(6 * k), 1.2, N, 0.25);
    return len + 0.3;
  },

  crumble(ctx, out, t, p, k, N) {
    const len = 1.6 + 1.4 * k;
    const rumble = noise(ctx, N, 'brown', t, len);
    chain(rumble, filt(ctx, 'lowpass', 220 * p), envGain(ctx, t, 1.1, 0.3, len), out);
    const mid = noise(ctx, N, 'pink', t, len);
    chain(mid, filt(ctx, 'bandpass', 500 * p, 0.6), envGain(ctx, t, 0.35, 0.15, len * 0.8), out);
    ONE_SHOTS._grains(ctx, out, t, p, Math.round(18 * k + 8), len * 0.9, N, 0.3);
    return len + 0.3;
  },

  /** internal: rock/debris grains */
  _grains(ctx, out, t, p, n, spread, N, vol = 0.3) {
    for (let i = 0; i < n; i++) {
      const tt = t + Math.pow(Math.random(), 1.6) * spread;
      const s = noise(ctx, N, 'white', tt, 0.08);
      chain(s, filt(ctx, 'bandpass', rand(300, 1800) * p, rand(2, 6)), envGain(ctx, tt, vol * rand(0.3, 1), 0.001, rand(0.02, 0.09)), out);
    }
    return spread + 0.1;
  },

  glass(ctx, out, t, p, k, N) {
    const n = Math.round(6 + 6 * k);
    for (let i = 0; i < n; i++) {
      const tt = t + Math.random() * 0.35 * k;
      const o = osc(ctx, Math.random() < 0.5 ? 'sine' : 'triangle', rand(2200, 6500) * p, tt, 0.9);
      chain(o, envGain(ctx, tt, rand(0.05, 0.16), 0.001, rand(0.15, 0.7)), out);
    }
    const sh = noise(ctx, N, 'white', t, 0.3);
    chain(sh, filt(ctx, 'highpass', 4500), envGain(ctx, t, 0.45, 0.001, 0.22), out);
    return 1.2;
  },

  whoosh(ctx, out, t, p, k, N) {
    const len = 0.35 + 0.15 * k;
    const s = noise(ctx, N, 'white', t, len);
    const bp = filt(ctx, 'bandpass', 400 * p, 1.4);
    bp.frequency.setValueAtTime(350 * p, t);
    bp.frequency.exponentialRampToValueAtTime(2600 * p, t + len * 0.45);
    bp.frequency.exponentialRampToValueAtTime(500 * p, t + len);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.7, t + len * 0.45);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    chain(s, bp, g, out);
    return len + 0.05;
  },

  sonic_boom(ctx, out, t, p, k, N) {
    // N-wave: two sharp pressure jumps (front + tail shock) then rolling rumble
    for (const dt of [0, 0.13]) {
      const c = noise(ctx, N, 'white', t + dt, 0.12);
      chain(c, filt(ctx, 'lowpass', 3500 * p), drive(ctx, 4), envGain(ctx, t + dt, 1, 0.001, 0.1), out);
      const th = osc(ctx, 'sine', 70 * p, t + dt, 0.4);
      th.frequency.exponentialRampToValueAtTime(30, t + dt + 0.3);
      chain(th, envGain(ctx, t + dt, 1, 0.002, 0.35), out);
    }
    const len = 2.2 + k;
    const r = noise(ctx, N, 'brown', t + 0.1, len);
    chain(r, filt(ctx, 'lowpass', 260), envGain(ctx, t + 0.1, 0.9, 0.05, len), out);
    return len + 0.3;
  },

  zap(ctx, out, t, p, k, N) {
    const len = 0.22 + 0.1 * k;
    const o = osc(ctx, 'sawtooth', 1200 * p, t, len);
    for (let s = 0; s < len; s += 0.012) o.frequency.setValueAtTime(rand(400, 3200) * p, t + s);
    chain(o, filt(ctx, 'highpass', 500), envGain(ctx, t, 0.35, 0.002, len), out);
    const c = noise(ctx, N, 'white', t, len);
    const g = envGain(ctx, t, 0.4, 0.001, len);
    for (let s = 0; s < len; s += 0.02) g.gain.setValueAtTime(Math.random() < 0.5 ? 0.0001 : 0.4 * (1 - s / len) + 0.001, t + s);
    chain(c, filt(ctx, 'bandpass', 4000, 0.8), g, out);
    return len + 0.05;
  },

  missile(ctx, out, t, p, k, N) {
    const len = 0.9;
    const s = noise(ctx, N, 'white', t, len);
    const bp = filt(ctx, 'bandpass', 900 * p, 1.2);
    bp.frequency.exponentialRampToValueAtTime(2400 * p, t + len);
    chain(s, bp, envGain(ctx, t, 1.0, 0.02, len), out);
    const o = osc(ctx, 'sawtooth', 180 * p, t, len);
    o.frequency.exponentialRampToValueAtTime(520 * p, t + len * 0.8);
    chain(o, filt(ctx, 'lowpass', 1200), envGain(ctx, t, 0.15, 0.01, len), out);
    return len + 0.1;
  },

  repulsor(ctx, out, t, p, k, N) {
    const o = osc(ctx, 'sine', 260 * p, t, 0.35);
    o.frequency.exponentialRampToValueAtTime(1300 * p, t + 0.06);
    o.frequency.exponentialRampToValueAtTime(380 * p, t + 0.3);
    chain(o, envGain(ctx, t, 0.8, 0.004, 0.3), out);
    const sq = osc(ctx, 'square', 85 * p, t, 0.35);
    chain(sq, filt(ctx, 'lowpass', 600), envGain(ctx, t, 0.6, 0.003, 0.28), out);
    const s = noise(ctx, N, 'white', t, 0.2);
    const bp = filt(ctx, 'bandpass', 3000 * p, 4);
    bp.frequency.exponentialRampToValueAtTime(700, t + 0.2);
    chain(s, bp, envGain(ctx, t, 0.4, 0.002, 0.18), out);
    return 0.4;
  },

  roar(ctx, out, t, p, k, N) {
    const len = 1.3 + 0.4 * k;
    const sum = ctx.createGain();
    for (const f of [72, 73.5, 108]) {
      const o = osc(ctx, 'sawtooth', f * p, t, len);
      o.frequency.linearRampToValueAtTime(f * p * 1.25, t + len * 0.3);
      o.frequency.linearRampToValueAtTime(f * p * 0.8, t + len);
      const lfo = osc(ctx, 'sine', 9, t, len);
      const lg = ctx.createGain();
      lg.gain.value = 4;
      chain(lfo, lg, o.frequency);
      o.connect(sum);
    }
    const n = noise(ctx, N, 'pink', t, len);
    n.connect(sum);
    const f1 = filt(ctx, 'bandpass', 520 * p, 2.5);
    const f2 = filt(ctx, 'bandpass', 950 * p, 3);
    const mix = ctx.createGain();
    sum.connect(f1).connect(mix);
    sum.connect(f2).connect(mix);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.9, t + 0.15);
    g.gain.setValueAtTime(0.9, t + len * 0.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    chain(mix, drive(ctx, 3), g, out);
    return len + 0.1;
  },

  land_heavy(ctx, out, t, p, k, N) {
    const len = 0.5 + 0.3 * k;
    const sub = osc(ctx, 'sine', 70 * p, t, len);
    sub.frequency.exponentialRampToValueAtTime(24, t + len);
    chain(sub, envGain(ctx, t, 1, 0.003, len), out);
    const r = noise(ctx, N, 'brown', t, len);
    chain(r, filt(ctx, 'lowpass', 450 * p), envGain(ctx, t, 0.9, 0.003, len), out);
    ONE_SHOTS._grains(ctx, out, t + 0.05, p, Math.round(4 * k), 0.6, N, 0.2);
    return len + 0.6;
  },

  // ------------------------------------------------------------ footsteps (k = weight: 1 human .. 3 giant)
  /** shared heel thump; heavier = lower and longer */
  _thump(ctx, out, t, p, k, vol) {
    const f = 120 / Math.sqrt(k);
    const o = osc(ctx, 'sine', f * p, t, 0.12 + 0.06 * k);
    o.frequency.exponentialRampToValueAtTime(Math.max(25, f * 0.45 * p), t + 0.08 + 0.05 * k);
    chain(o, envGain(ctx, t, vol, 0.002, 0.08 + 0.06 * k), out);
  },
  step_ground(ctx, out, t, p, k, N) {
    ONE_SHOTS._thump(ctx, out, t, p, k, 0.5);
    const s = noise(ctx, N, 'pink', t, 0.08);
    chain(s, filt(ctx, 'bandpass', rand(900, 1300) * p, 1.2), envGain(ctx, t, 0.35, 0.002, 0.05), out);
    return 0.2 + 0.06 * k;
  },
  step_road(ctx, out, t, p, k, N) {
    ONE_SHOTS._thump(ctx, out, t, p, k, 0.45);
    const s = noise(ctx, N, 'white', t, 0.06);
    chain(s, filt(ctx, 'bandpass', rand(1800, 2600) * p, 2.5), envGain(ctx, t, 0.3, 0.001, 0.035), out);
    return 0.2 + 0.06 * k;
  },
  step_grass(ctx, out, t, p, k, N) {
    ONE_SHOTS._thump(ctx, out, t, p, k, 0.3);
    const s = noise(ctx, N, 'white', t, 0.14);
    chain(s, filt(ctx, 'highpass', 2500 * p), envGain(ctx, t, 0.16, 0.01, 0.1), out);
    return 0.22;
  },
  step_roof(ctx, out, t, p, k, N) {
    // gravel roof: thump + a few crunchy grains
    ONE_SHOTS._thump(ctx, out, t, p, k, 0.4);
    ONE_SHOTS._grains(ctx, out, t, p * 1.6, 4 + Math.round(k), 0.06, N, 0.22);
    return 0.25;
  },
  step_debris(ctx, out, t, p, k, N) {
    ONE_SHOTS._thump(ctx, out, t, p, k, 0.45);
    ONE_SHOTS._grains(ctx, out, t, p, 6 + Math.round(2 * k), 0.12, N, 0.3);
    const c = osc(ctx, 'triangle', rand(1400, 2400) * p, t + 0.02, 0.1);
    chain(c, envGain(ctx, t + 0.02, 0.06, 0.001, 0.08), out);
    return 0.3;
  },
  step_metal(ctx, out, t, p, k, N) {
    ONE_SHOTS._thump(ctx, out, t, p, k, 0.4);
    [1, 2.76, 5.4].forEach((m, i) => {
      const o = osc(ctx, 'sine', 420 * m * p * rand(0.97, 1.03), t, 0.4);
      chain(o, envGain(ctx, t, 0.12 / (i + 1), 0.001, 0.3 / (i + 1)), out);
    });
    return 0.45;
  },
  step_water(ctx, out, t, p, k, N) {
    const len = 0.18 + 0.08 * k;
    const s = noise(ctx, N, 'white', t, len);
    const bp = filt(ctx, 'bandpass', 700 * p, 1.4);
    bp.frequency.exponentialRampToValueAtTime(2600 * p, t + len * 0.6);
    chain(s, bp, envGain(ctx, t, 0.45, 0.006, len), out);
    const b = osc(ctx, 'sine', rand(500, 800) * p, t + 0.03, 0.08);
    b.frequency.exponentialRampToValueAtTime(1400 * p, t + 0.09);
    chain(b, envGain(ctx, t + 0.03, 0.08, 0.002, 0.05), out);
    return len + 0.05;
  },
  /** giant footfall: sub thud + rumble + grit (k ~2..4) */
  step_heavy(ctx, out, t, p, k, N) {
    const len = 0.35 + 0.1 * k;
    const sub = osc(ctx, 'sine', 55 * p, t, len);
    sub.frequency.exponentialRampToValueAtTime(26, t + len);
    chain(sub, envGain(ctx, t, 0.9, 0.003, len), out);
    const r = noise(ctx, N, 'brown', t, len);
    chain(r, filt(ctx, 'lowpass', 320 * p), envGain(ctx, t, 0.7, 0.004, len * 0.8), out);
    ONE_SHOTS._grains(ctx, out, t + 0.03, p * 0.8, 3 + Math.round(k), 0.25, N, 0.14);
    return len + 0.3;
  },

  ui_click(ctx, out, t, p) {
    const o = osc(ctx, 'square', 1700 * p, t, 0.04);
    o.frequency.exponentialRampToValueAtTime(900 * p, t + 0.03);
    chain(o, filt(ctx, 'lowpass', 3500), envGain(ctx, t, 0.5, 0.001, 0.035), out);
    return 0.06;
  },

  ui_select(ctx, out, t, p) {
    [523, 784, 1046].forEach((f, i) => {
      const tt = t + i * 0.06;
      const o = osc(ctx, 'triangle', f * p, tt, 0.3);
      chain(o, envGain(ctx, tt, 0.22, 0.004, 0.25), out);
    });
    return 0.5;
  },

  /** fallback for unknown names: a soft blip */
  _blip(ctx, out, t, p) {
    const o = osc(ctx, 'sine', 440 * p, t, 0.12);
    o.frequency.exponentialRampToValueAtTime(660 * p, t + 0.08);
    chain(o, envGain(ctx, t, 0.45, 0.003, 0.1), out);
    return 0.15;
  },
};

// Aliases that powers may plausibly use.
const ALIAS = {
  impact: 'smash', hit: 'punch', boom: 'explosion', thunder: 'sonic_boom', clap: 'sonic_boom', crash: 'smash',
  debris: 'crumble', shatter: 'glass', dash: 'whoosh', swoosh: 'whoosh', laser: 'repulsor', shock: 'zap',
  electric: 'zap', lightning: 'zap', rocket: 'missile', land: 'land_heavy', stomp: 'land_heavy', click: 'ui_click',
  select: 'ui_select', throw: 'whoosh', grab: 'punch', ice: 'glass',
};
export function resolveOneShot(name) {
  return ONE_SHOTS[name] ?? ONE_SHOTS[ALIAS[name]] ?? ONE_SHOTS._blip;
}

// ---------------------------------------------------------------- loops
function lfo(ctx, freq, depth, target) {
  const o = osc(ctx, 'sine', freq, ctx.currentTime, null);
  const g = ctx.createGain();
  g.gain.value = depth;
  o.connect(g).connect(target);
  return o;
}

export const LOOPS = {
  beam(ctx, out, N) {
    const t = ctx.currentTime;
    const base = [110, 111.6, 220.5];
    const oscs = base.map((f, i) => osc(ctx, i === 2 ? 'square' : 'sawtooth', f, t, null));
    const lp = filt(ctx, 'lowpass', 1500, 6);
    const sum = ctx.createGain();
    sum.gain.value = 0.25;
    oscs.forEach((o) => o.connect(sum));
    const wob = lfo(ctx, 7, 500, lp.frequency);
    const hiss = noise(ctx, N, 'white', t, 0, true);
    const hg = ctx.createGain();
    hg.gain.value = 0.12;
    chain(hiss, filt(ctx, 'bandpass', 3200, 1.2), hg, out);
    chain(sum, lp, out);
    return {
      setPitch(p) { oscs.forEach((o, i) => o.frequency.setTargetAtTime(base[i] * p, ctx.currentTime, 0.05)); },
      stop(at) { [...oscs, wob, hiss].forEach((n) => n.stop(at)); },
    };
  },

  freeze(ctx, out, N) {
    const t = ctx.currentTime;
    const s = noise(ctx, N, 'white', t, 0, true);
    const bp = filt(ctx, 'bandpass', 4200, 0.8);
    const g = ctx.createGain();
    g.gain.value = 0.45;
    const trem = lfo(ctx, 11, 0.18, g.gain);
    chain(s, bp, filt(ctx, 'highpass', 1500), g, out);
    const sh = osc(ctx, 'sine', 1850, t, null);
    const sg = ctx.createGain();
    sg.gain.value = 0.05;
    const shl = lfo(ctx, 5.5, 0.04, sg.gain);
    chain(sh, sg, out);
    return {
      setPitch(p) { bp.frequency.setTargetAtTime(4200 * p, ctx.currentTime, 0.05); sh.frequency.setTargetAtTime(1850 * p, ctx.currentTime, 0.05); },
      stop(at) { [s, trem, sh, shl].forEach((n) => n.stop(at)); },
    };
  },

  thruster(ctx, out, N) {
    const t = ctx.currentTime;
    const r = noise(ctx, N, 'brown', t, 0, true);
    const lp = filt(ctx, 'lowpass', 500, 1);
    const rg = ctx.createGain();
    rg.gain.value = 0.9;
    chain(r, lp, rg, out);
    const h = noise(ctx, N, 'white', t, 0, true);
    const bp = filt(ctx, 'bandpass', 1600, 0.9);
    const hg = ctx.createGain();
    hg.gain.value = 0.18;
    const flick = lfo(ctx, 13, 0.05, hg.gain);
    chain(h, bp, hg, out);
    return {
      setPitch(p) { lp.frequency.setTargetAtTime(500 * p, ctx.currentTime, 0.08); bp.frequency.setTargetAtTime(1600 * p, ctx.currentTime, 0.08); },
      stop(at) { [r, h, flick].forEach((n) => n.stop(at)); },
    };
  },

  wind(ctx, out, N) {
    const t = ctx.currentTime;
    const s = noise(ctx, N, 'pink', t, 0, true);
    const bp = filt(ctx, 'bandpass', 520, 0.9);
    const sweep = lfo(ctx, 0.11, 220, bp.frequency);
    const g = ctx.createGain();
    g.gain.value = 0.8;
    const gust = lfo(ctx, 0.17, 0.3, g.gain);
    const s2 = noise(ctx, N, 'white', t, 0, true);
    const hp = filt(ctx, 'bandpass', 2400, 1.5);
    const g2 = ctx.createGain();
    g2.gain.value = 0.05;
    chain(s2, hp, g2, out);
    chain(s, bp, g, out);
    return {
      setPitch(p) { bp.frequency.setTargetAtTime(520 * p, ctx.currentTime, 0.2); hp.frequency.setTargetAtTime(2400 * p, ctx.currentTime, 0.2); },
      stop(at) { [s, sweep, gust, s2].forEach((n) => n.stop(at)); },
    };
  },

  /** distant city traffic: low brown rumble + faint tonal engine hum */
  traffic(ctx, out, N) {
    const t = ctx.currentTime;
    const r = noise(ctx, N, 'brown', t, 0, true);
    const lp = filt(ctx, 'lowpass', 180, 0.7);
    const g = ctx.createGain();
    g.gain.value = 0.7;
    const swell = lfo(ctx, 0.05, 0.25, g.gain);
    chain(r, lp, g, out);
    const hum = osc(ctx, 'sawtooth', 58, t, null);
    const hg = ctx.createGain();
    hg.gain.value = 0.025;
    chain(hum, filt(ctx, 'lowpass', 220), hg, out);
    return {
      setPitch(p) { lp.frequency.setTargetAtTime(180 * p, ctx.currentTime, 0.2); },
      stop(at) { [r, swell, hum].forEach((n) => n.stop(at)); },
    };
  },

  _hum(ctx, out) {
    const t = ctx.currentTime;
    const o = osc(ctx, 'triangle', 160, t, null);
    const g = ctx.createGain();
    g.gain.value = 0.15;
    chain(o, g, out);
    return { setPitch(p) { o.frequency.setTargetAtTime(160 * p, ctx.currentTime, 0.05); }, stop(at) { o.stop(at); } };
  },
};
const LOOP_ALIAS = { laser: 'beam', heat: 'beam', heat_vision: 'beam', frost: 'freeze', breath: 'freeze', jet: 'thruster', boost: 'thruster', flight: 'wind', engine: 'thruster', tornado: 'wind', vortex: 'wind' };
export function resolveLoop(name) {
  return LOOPS[name] ?? LOOPS[LOOP_ALIAS[name]] ?? LOOPS._hum;
}

/** How far each sound carries (metres) — drives distance attenuation, air absorption and sound-travel delay. */
export const REACH = {
  punch: 60, smash: 250, explosion: 900, crumble: 700, glass: 120, whoosh: 60, sonic_boom: 2500, zap: 120,
  missile: 250, repulsor: 200, roar: 600, land_heavy: 400, beam: 200, freeze: 100, thruster: 300, wind: 60,
  ui_click: Infinity, ui_select: Infinity,
  step_ground: 35, step_road: 35, step_grass: 30, step_roof: 35, step_debris: 45, step_metal: 50, step_water: 45, step_heavy: 160,
};
/** Sounds that should be occlusion-tested (loud enough that a wall in the way matters). */
export const LOUD = new Set(['explosion', 'sonic_boom', 'crumble', 'smash', 'land_heavy', 'roar', 'missile', 'repulsor', 'zap', 'step_heavy']);
/** Sounds loud enough that the speed-of-sound delay is worth simulating. */
export const DELAYED = new Set(['explosion', 'sonic_boom', 'crumble', 'smash', 'land_heavy', 'roar']);

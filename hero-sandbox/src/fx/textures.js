import * as THREE from 'three';

/**
 * Procedural FX textures (no network assets). Everything is generated once at boot.
 *
 * Sprite atlas (8x8 cells, cell size by quality):
 *   0..15  smoke puff flipbook (rgb = baked self-shadow lighting, a = density)
 *   16..31 flame-lick flipbook (a = temperature; colour comes from the shader's blackbody ramp)
 *   32 soft glow · 33 ring · 34 streak (long axis = u) · 35 flare/star · 36..39 chips/shards
 * Decal atlas (4x2 cells): R = albedo, G = glow mask, A = coverage
 *   0 scorch · 1 crack · 2 crater · 3 frost · 4 scuff
 */
export const CELL = { SMOKE: 0, SMOKE_N: 16, FLAME: 16, FLAME_N: 16, GLOW: 32, RING: 33, STREAK: 34, FLARE: 35, SHARD: 36, SHARD_N: 4 };
export const DECAL_CELL = { scorch: 0, crack: 1, crater: 2, frost: 3, scuff: 4 };

// ---------------------------------------------------------------- noise
const PERM = new Uint8Array(512);
{
  let s = 1337;
  const p = [...Array(256).keys()];
  for (let i = 255; i > 0; i--) {
    s = (s * 16807) % 2147483647;
    const j = s % (i + 1);
    [p[i], p[j]] = [p[j], p[i]];
  }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
}
const fade = (t) => t * t * (3 - 2 * t);
function vnoise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const X = xi & 255, Y = yi & 255, Z = zi & 255;
  const u = fade(xf), v = fade(yf), w = fade(zf);
  const h = (a, b, c) => PERM[PERM[PERM[a] + b] + c] / 255;
  const X1 = (X + 1) & 255, Y1 = (Y + 1) & 255, Z1 = (Z + 1) & 255;
  const l = (a, b, t) => a + (b - a) * t;
  return l(
    l(l(h(X, Y, Z), h(X1, Y, Z), u), l(h(X, Y1, Z), h(X1, Y1, Z), u), v),
    l(l(h(X, Y, Z1), h(X1, Y, Z1), u), l(h(X, Y1, Z1), h(X1, Y1, Z1), u), v),
    w,
  );
}
export function fbm(x, y, z, oct = 4) {
  let a = 0.5, f = 1, s = 0, n = 0;
  for (let i = 0; i < oct; i++) {
    s += vnoise(x * f, y * f, z * f + i * 17.3) * a;
    n += a;
    a *= 0.5;
    f *= 2.03;
  }
  return s / n;
}
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------- sprite atlas
export function makeSpriteAtlas(cell) {
  const N = 8;
  const W = cell * N;
  const data = new Uint8ClampedArray(W * W * 4);
  const dens = new Float32Array(cell * cell);
  const put = (ci, fn) => {
    const ox = (ci % N) * cell, oy = Math.floor(ci / N) * cell;
    for (let y = 0; y < cell; y++)
      for (let x = 0; x < cell; x++) {
        const r = fn((x + 0.5) / cell * 2 - 1, (y + 0.5) / cell * 2 - 1, x, y);
        const o = ((oy + y) * W + ox + x) * 4;
        data[o] = r[0] * 255;
        data[o + 1] = r[1] * 255;
        data[o + 2] = r[2] * 255;
        data[o + 3] = r[3] * 255;
      }
  };
  const out = [0, 0, 0, 0];
  const sc = 64 / cell; // keep noise frequency independent of resolution

  // smoke puffs: evolving billows, expanding + eroding; light baked from above-left
  for (let f = 0; f < CELL.SMOKE_N; f++) {
    const t = f / (CELL.SMOKE_N - 1);
    const R = 0.55 + 0.33 * t;
    for (let y = 0; y < cell; y++)
      for (let x = 0; x < cell; x++) {
        const u = (x + 0.5) / cell * 2 - 1, v = (y + 0.5) / cell * 2 - 1;
        const r = Math.hypot(u, v);
        const n = fbm(u * 2.3 + 5, v * 2.3 + 9, t * 1.6, 4);
        let d = clamp01((R - r) / R * 1.6 + (n - 0.5) * 1.5);
        d = smooth(0.08 + 0.4 * t, 0.85, d) * (1 - 0.45 * t);
        d *= smooth(1, 0.82, r); // window to cell edge
        dens[y * cell + x] = d;
      }
    const sh = Math.max(1, Math.round(cell * 0.06));
    put(CELL.SMOKE + f, (u, v, x, y) => {
      const d = dens[y * cell + x];
      const dl = dens[Math.max(0, y - sh) * cell + Math.max(0, x - sh)];
      const lit = clamp01(0.62 + (d - dl) * 1.4 - v * 0.18);
      out[0] = out[1] = out[2] = lit;
      out[3] = d;
      return out;
    });
  }
  // flame licks: rising stretched noise, looping
  for (let f = 0; f < CELL.FLAME_N; f++) {
    const t = f / CELL.FLAME_N;
    const ang = t * Math.PI * 2;
    put(CELL.FLAME + f, (u, v) => {
      const h = (1 - v) * 0.5; // 0 bottom .. 1 top
      const n = fbm(u * 2.6 + Math.cos(ang) * 0.6, (v + t * 2) * 2.2, Math.sin(ang) * 0.6 + 3, 4);
      const width = 0.75 * (1 - h * 0.75) + 0.05;
      const shape = clamp01(1 - Math.pow(Math.abs(u + (n - 0.5) * 0.5 * h) / width, 2)) * clamp01(1 - h * 1.05);
      const T = clamp01(shape * 1.45 + (n - 0.5) * 1.1 - h * 0.25) * smooth(1, 0.85, Math.max(Math.abs(u), Math.abs(v)));
      out[0] = out[1] = out[2] = 1;
      out[3] = smooth(0.05, 0.95, T);
      return out;
    });
  }
  put(CELL.GLOW, (u, v) => {
    const r = Math.hypot(u, v);
    out[0] = out[1] = out[2] = 1;
    out[3] = clamp01(Math.exp(-r * r * 5) - 0.007) * smooth(1, 0.9, r);
    return out;
  });
  put(CELL.RING, (u, v) => {
    const r = Math.hypot(u, v);
    const n = fbm(Math.atan2(v, u) * 3 + 10, r * 3, 1, 3);
    out[0] = out[1] = out[2] = 1;
    out[3] = clamp01(Math.exp(-Math.pow((r - 0.8) / 0.09, 2)) * (0.65 + 0.7 * n) + Math.exp(-Math.pow((r - 0.75) / 0.25, 2)) * 0.25) * smooth(1, 0.95, r);
    return out;
  });
  put(CELL.STREAK, (u, v) => {
    // head at u=+1 brighter, tail fades toward u=-1
    const along = clamp01((u + 1) * 0.5);
    out[0] = out[1] = out[2] = 1;
    out[3] = Math.exp(-v * v * 9) * Math.pow(along, 0.8) * smooth(1, 0.85, Math.abs(u));
    return out;
  });
  put(CELL.FLARE, (u, v) => {
    const r = Math.hypot(u, v);
    const rays = Math.exp(-Math.abs(u) * 28) * Math.exp(-Math.abs(v) * 2.5) + Math.exp(-Math.abs(v) * 28) * Math.exp(-Math.abs(u) * 2.5);
    out[0] = out[1] = out[2] = 1;
    out[3] = clamp01(Math.exp(-r * r * 14) + rays * 0.6 + Math.exp(-r * r * 3) * 0.25) * smooth(1, 0.85, r);
    return out;
  });
  // chips / shards: irregular polygons with a lit facet
  for (let s = 0; s < CELL.SHARD_N; s++) {
    const k = 5 + s;
    const rad = [];
    for (let i = 0; i < k; i++) rad.push(0.45 + vnoise(i * 3.1, s * 7.7, 0.5) * 0.5 * (s === 3 ? 0.6 : 1));
    put(CELL.SHARD + s, (u, v) => {
      const a = (Math.atan2(v, u) / (Math.PI * 2) + 1) % 1;
      const fi = a * k, i0 = Math.floor(fi) % k, i1 = (i0 + 1) % k;
      const edge = rad[i0] + (rad[i1] - rad[i0]) * (fi - Math.floor(fi));
      const r = Math.hypot(u * (s === 3 ? 0.55 : 1), v);
      const inside = smooth(edge, edge - 0.06 * sc, r);
      const rim = smooth(edge - 0.25, edge, r);
      const facet = 0.78 + Math.sin(Math.atan2(v, u) * 1.5 + s * 2) * 0.1 + (-u - v) * 0.12 - rim * 0.25;
      out[0] = out[1] = out[2] = clamp01(facet * (0.8 + fbm(u * 5, v * 5, s, 3) * 0.4));
      out[3] = inside;
      return out;
    });
  }
  const tex = new THREE.DataTexture(new Uint8Array(data.buffer), W, W, THREE.RGBAFormat);
  tex.flipY = false;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return { tex, cells: N };
}

// ---------------------------------------------------------------- decal atlas
export function makeDecalAtlas(cell) {
  const CX = 4, CY = 2;
  const cv = document.createElement('canvas');
  cv.width = cell * CX;
  cv.height = cell * CY;
  const g = cv.getContext('2d');
  const img = g.createImageData(cv.width, cv.height);
  const W = cv.width;
  const put = (ci, fn) => {
    const ox = (ci % CX) * cell, oy = Math.floor(ci / CX) * cell;
    for (let y = 0; y < cell; y++)
      for (let x = 0; x < cell; x++) {
        const r = fn((x + 0.5) / cell * 2 - 1, (y + 0.5) / cell * 2 - 1);
        const o = ((oy + y) * W + ox + x) * 4;
        img.data[o] = r[0] * 255;
        img.data[o + 1] = r[1] * 255;
        img.data[o + 2] = r[2] * 255;
        img.data[o + 3] = r[3] * 255;
      }
  };
  const o = [0, 0, 0, 0];
  put(DECAL_CELL.scorch, (u, v) => {
    const r = Math.hypot(u, v);
    const n = fbm(u * 3 + 1, v * 3 + 2, 0.3, 4);
    const cov = smooth(0.95, 0.35, r + (n - 0.5) * 0.55);
    o[0] = 0.05 + n * 0.12;
    o[1] = smooth(0.45, 0.0, r + (n - 0.5) * 0.4);
    o[2] = 0;
    o[3] = cov * (0.75 + 0.25 * n);
    return o;
  });
  put(DECAL_CELL.crater, (u, v) => {
    const r = Math.hypot(u, v);
    const n = fbm(u * 4 + 7, v * 4 + 3, 0.8, 4);
    const rr = r + (n - 0.5) * 0.25;
    const rim = Math.exp(-Math.pow((rr - 0.62) / 0.12, 2));
    const bowl = smooth(0.7, 0.1, rr);
    o[0] = clamp01(0.12 + bowl * 0.1 + rim * 0.35 + n * 0.1);
    o[1] = smooth(0.3, 0.0, rr);
    o[2] = 0;
    o[3] = clamp01(bowl * 0.85 + rim * 0.9) * smooth(1, 0.8, r);
    return o;
  });
  put(DECAL_CELL.frost, (u, v) => {
    const r = Math.hypot(u, v);
    const a = Math.atan2(v, u);
    const n = fbm(u * 5 + 4, v * 5, 2, 4);
    const spokes = Math.pow(Math.abs(Math.cos(a * 3 + n * 2)), 18) * smooth(0.95, 0.2, r);
    const cov = smooth(0.9, 0.3, r + (n - 0.5) * 0.6);
    o[0] = 0.75 + 0.25 * n;
    o[1] = clamp01(spokes * 0.8 + smooth(0.4, 0, r) * 0.4);
    o[2] = 0;
    o[3] = clamp01(cov * (0.45 + 0.4 * n) + spokes * 0.6);
    return o;
  });
  put(DECAL_CELL.scuff, (u, v) => {
    const n = fbm(u * 1.5, v * 12, 5, 3);
    const cov = smooth(1, 0.4, Math.hypot(u * 0.8, v * 1.6)) * smooth(0.45, 0.65, n);
    o[0] = 0.18 + n * 0.1;
    o[1] = 0;
    o[2] = 0;
    o[3] = cov * 0.8;
    return o;
  });
  g.putImageData(img, 0, 0);
  // crack: branching random-walk lines drawn with canvas strokes into cell 1 (alpha), then dark
  {
    const ox = cell, oy = 0;
    g.save();
    g.beginPath();
    g.rect(ox, oy, cell, cell);
    g.clip();
    let s = 99;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    g.strokeStyle = 'rgba(20,18,16,1)';
    g.lineCap = 'round';
    const c = cell / 2;
    const walk = (x, y, ang, len, w, depth) => {
      g.lineWidth = w;
      g.beginPath();
      g.moveTo(x, y);
      const steps = 7;
      for (let i = 0; i < steps; i++) {
        ang += (rnd() - 0.5) * 0.9;
        x += Math.cos(ang) * len / steps;
        y += Math.sin(ang) * len / steps;
        g.lineTo(x, y);
        if (depth < 2 && rnd() < 0.28) {
          g.stroke();
          walk(x, y, ang + (rnd() < 0.5 ? -1 : 1) * (0.5 + rnd() * 0.6), len * 0.45, Math.max(w * 0.6, 0.6), depth + 1);
          g.lineWidth = w;
          g.beginPath();
          g.moveTo(x, y);
        }
        g.lineWidth = w *= 0.86;
      }
      g.stroke();
    };
    const arms = 7;
    for (let i = 0; i < arms; i++) walk(ox + c, oy + c, (i / arms) * Math.PI * 2 + rnd() * 0.5, c * (0.65 + rnd() * 0.3), cell / 14 + 1, 0);
    const gr = g.createRadialGradient(ox + c, oy + c, 0, ox + c, oy + c, c * 0.3);
    gr.addColorStop(0, 'rgba(25,22,20,0.9)');
    gr.addColorStop(1, 'rgba(25,22,20,0)');
    g.fillStyle = gr;
    g.fillRect(ox, oy, cell, cell);
    g.restore();
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.colorSpace = THREE.NoColorSpace;
  return { tex, cx: CX, cy: CY };
}

/** Soft ring (shockwave), 1D-ish radial gradient with a bright leading edge. */
export function makeRingTexture(size = 128) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const g = cv.getContext('2d');
  const gr = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gr.addColorStop(0, 'rgba(255,255,255,0)');
  gr.addColorStop(0.55, 'rgba(255,255,255,0.06)');
  gr.addColorStop(0.86, 'rgba(255,255,255,0.45)');
  gr.addColorStop(0.95, 'rgba(255,255,255,1)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, size, size);
  return new THREE.CanvasTexture(cv);
}

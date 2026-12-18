import * as THREE from 'three';
import { makeRng } from './rng.js';

/**
 * Tileable value-noise fBm, generated on the CPU once (no network assets).
 *   R: broad cloud fBm (5 octaves)   G: detail fBm (other seed)   B: cellular-ish speckle   A: 1
 * Used by: sky clouds, cloud shadows, puddle masks, foliage variation, water foam breakup.
 */
function lattice(n, rng) {
  const a = new Float32Array(n * n);
  for (let i = 0; i < a.length; i++) a[i] = rng();
  return a;
}

function fbm(size, seed, octaves, base) {
  const rng = makeRng(seed);
  const out = new Float32Array(size * size);
  let amp = 0.5, total = 0;
  for (let o = 0; o < octaves; o++) {
    const n = base << o; // lattice cells per tile (power of two => tileable)
    const L = lattice(n, rng);
    const s = n / size;
    for (let y = 0; y < size; y++) {
      const fy = y * s, y0 = Math.floor(fy), ty = fy - y0, sy = ty * ty * (3 - 2 * ty);
      const r0 = (y0 % n) * n, r1 = ((y0 + 1) % n) * n;
      for (let x = 0; x < size; x++) {
        const fx = x * s, x0 = Math.floor(fx), tx = fx - x0, sx = tx * tx * (3 - 2 * tx);
        const c0 = x0 % n, c1 = (x0 + 1) % n;
        const a = L[r0 + c0] + (L[r0 + c1] - L[r0 + c0]) * sx;
        const b = L[r1 + c0] + (L[r1 + c1] - L[r1 + c0]) * sx;
        out[y * size + x] += (a + (b - a) * sy) * amp;
      }
    }
    total += amp;
    amp *= 0.5;
  }
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return out;
}

let _tex = null;
export function noiseTexture() {
  if (_tex) return _tex;
  const S = 256;
  const r = fbm(S, 31, 5, 4);
  const g = fbm(S, 57, 4, 16);
  const b = fbm(S, 91, 2, 64);
  // stretch contrast so thresholds behave predictably
  const norm = (a) => {
    let lo = 1, hi = 0;
    for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; }
    for (let i = 0; i < a.length; i++) a[i] = (a[i] - lo) / (hi - lo);
  };
  norm(r); norm(g); norm(b);
  const data = new Uint8Array(S * S * 4);
  for (let i = 0; i < S * S; i++) {
    data[i * 4] = r[i] * 255;
    data[i * 4 + 1] = g[i] * 255;
    data[i * 4 + 2] = b[i] * 255;
    data[i * 4 + 3] = 255;
  }
  const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  _tex = t;
  return t;
}

/** Kelvin -> linear RGB (Tanner Helland fit, normalised so max channel = 1). */
export function kelvinToRGB(K, out = new THREE.Color()) {
  const t = K / 100;
  let r, g, b;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  const c = (v) => Math.min(255, Math.max(0, v)) / 255;
  out.setRGB(c(r), c(g), c(b), THREE.SRGBColorSpace); // stores linear
  const m = Math.max(out.r, out.g, out.b) || 1;
  return out.multiplyScalar(1 / m);
}

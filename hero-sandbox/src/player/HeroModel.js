import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { G } from '../core/Physics.js';

/**
 * Procedural "premium action figure" humanoid (~1.85 m, feet at y=0 of the group).
 *
 * Geometry: one continuous sculpted body (lathe-style tubes with muscle deforms, chamfered conforming
 * armour plates, bevelled emblems) assembled per bone, then merged into ONE THREE.SkinnedMesh per material
 * (smooth joint weights at shoulders/elbows/wrists/hips/knees/ankles/neck). The skeleton bones ARE the part
 * pivots, so everything that parents markers/props to `model.parts.*` keeps working.
 * Materials: MeshPhysicalMaterial on medium/high (clear-coat armour, sheen fabric/skin), MeshStandardMaterial
 * on low; per-vertex albedo + roughness/metalness/clear-coat/sheen masks, canvas-generated tiling normal +
 * roughness (+ emissive) detail maps and a fresnel rim / skin back-scatter term injected via onBeforeCompile.
 *
 *   const model = new HeroModel(palette)            // generic hero
 *   class X extends HeroModel { constructor(){ super(palette, body); ...add pieces...; this.finish(); } }
 *   model.group / model.root                         // root = lean/bank/squash pivot inside group
 *   model.parts  -> { hips, torso, chest, neck, head, armL, armR, foreL, foreR, handL, handR,
 *                     legL, legR, shinL, shinR, footL, footR }
 *   model.animate(dt, state)  state: { speed, grounded, flying, flySpeed, verticalSpeed }
 *   model.pose = 'fly'|'punch'|'smash'|'charge'|<defined via definePose>   (one frame; eased in/out)
 *   model.squashAmount  (+squash / -stretch, volume preserving, applied to model.root)
 *   model.style         gait/idle tuning (see STYLE)
 */

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const damp = (k, dt) => 1 - Math.exp(-k * dt);
const gauss = (x, c, s) => Math.exp(-((x - c) * (x - c)) / (2 * s * s));
const wrapA = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export const heroQuality = () => globalThis.__game?.quality ?? 'medium';

/** Surface presets: [roughness, metalness, clearcoat mask, sheen mask] */
export const SURF = {
  fabric: [0.68, 0, 0, 1],
  satin: [0.34, 0, 0.6, 0.25],
  gloss: [0.22, 0, 1, 0],
  gold: [0.26, 1, 0.7, 0],
  metal: [0.36, 0.9, 0.5, 0],
  gunmetal: [0.42, 0.75, 1, 0],
  rough: [0.85, 0.1, 0, 0],
  skin: [0.52, 0, 0, 1],
  hair: [0.5, 0, 0, 1],
  rubber: [0.8, 0, 0, 0.2],
  eye: [0.12, 0, 0, 0],
};

// =====================================================================================
// Canvas detail textures (tiling normal + roughness [+ emissive]); cached and shared.
// =====================================================================================
const TEX = new Map();
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
function tileNoise(S, cells, rnd) {
  const g = new Float32Array(cells * cells).map(() => rnd());
  const out = new Float32Array(S * S);
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const fx = (x / S) * cells,
        fy = (y / S) * cells;
      const x0 = Math.floor(fx),
        y0 = Math.floor(fy);
      let tx = fx - x0,
        ty = fy - y0;
      tx = tx * tx * (3 - 2 * tx);
      ty = ty * ty * (3 - 2 * ty);
      const a = g[(y0 % cells) * cells + (x0 % cells)],
        b = g[(y0 % cells) * cells + ((x0 + 1) % cells)],
        c = g[((y0 + 1) % cells) * cells + (x0 % cells)],
        d = g[((y0 + 1) % cells) * cells + ((x0 + 1) % cells)];
      out[y * S + x] = a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
    }
  return out;
}
function canvasOf(S) {
  const c = document.createElement('canvas');
  c.width = c.height = S;
  return c;
}
/** Height field (0..1, tiling) -> tangent-space normal map canvas. */
export function normalCanvasFromHeight(H, S, strength) {
  const c = canvasOf(S);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);
  const d = img.data;
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const dx = H[y * S + ((x + 1) % S)] - H[y * S + ((x - 1 + S) % S)];
      const dy = H[((y + 1) % S) * S + x] - H[((y - 1 + S) % S) * S + x];
      let nx = -dx * strength,
        ny = dy * strength,
        nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l;
      ny /= l;
      nz /= l;
      const i = (y * S + x) * 4;
      d[i] = (nx * 0.5 + 0.5) * 255;
      d[i + 1] = (ny * 0.5 + 0.5) * 255;
      d[i + 2] = (nz * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  return c;
}
function grayCanvas(V, S, rgb = null) {
  const c = canvasOf(S);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);
  const d = img.data;
  for (let i = 0; i < S * S; i++) {
    const v = clamp(V[i], 0, 1) * 255;
    d[i * 4] = rgb ? v * rgb[0] : v;
    d[i * 4 + 1] = rgb ? v * rgb[1] : v;
    d[i * 4 + 2] = rgb ? v * rgb[2] : v;
    d[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}
function toTex(canvas, srgb = false) {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 4;
  t.userData.shared = true;
  return t;
}

/**
 * Tiling detail maps. kinds: 'hex' (micro hex tech-weave), 'rib' (pressure-suit ribs), 'weave' (cloth),
 * 'panel' (armour panel lines + rivets; also returns an emissive mask), 'skin' (pores), 'wrap' (bandage cloth).
 */
export function detailMaps(kind, size = 256) {
  const key = kind + size;
  if (TEX.has(key)) return TEX.get(key);
  const S = size;
  const H = new Float32Array(S * S);
  const R = new Float32Array(S * S);
  let E = null;
  const rnd = rng(kind.length * 977 + kind.charCodeAt(0) * 31);
  const n1 = tileNoise(S, 8, rnd),
    n2 = tileNoise(S, 32, rnd),
    n3 = tileNoise(S, 64, rnd);
  let strength = 2;
  if (kind === 'hex') {
    const N = 12,
      M = 7; // ~square cells
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++) {
        const px = (x / S) * N,
          py = (y / S) * M * 1.7320508;
        const ax = (((px % 1) + 1) % 1) - 0.5,
          ay = (((py % 1.7320508) + 1.7320508) % 1.7320508) - 0.8660254;
        const bx = ((((px - 0.5) % 1) + 1) % 1) - 0.5,
          by = ((((py - 0.8660254) % 1.7320508) + 1.7320508) % 1.7320508) - 0.8660254;
        const [gx, gy] = ax * ax + ay * ay < bx * bx + by * by ? [ax, ay] : [bx, by];
        const hx = Math.max(Math.abs(gx) * 0.866 + Math.abs(gy) * 0.5, Math.abs(gy));
        const e = 0.5 - hx;
        const i = y * S + x;
        H[i] = smooth(0, 0.09, e) * 0.8 + n2[i] * 0.2;
        R[i] = 0.82 + n1[i] * 0.18 - smooth(0, 0.09, e) * 0.1;
      }
    strength = 2.2;
  } else if (kind === 'rib') {
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++) {
        const i = y * S + x;
        const r = Math.sin(((x + y * 0.5) / S) * TAU * 20);
        H[i] = Math.pow(Math.abs(r), 0.6) * 0.75 + n3[i] * 0.25;
        R[i] = 0.8 + n1[i] * 0.2;
      }
    strength = 1.6;
  } else if (kind === 'weave' || kind === 'wrap') {
    const k = kind === 'wrap' ? 6 : 3;
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++) {
        const i = y * S + x;
        const cx = Math.floor(x / k),
          cy = Math.floor(y / k);
        const over = (cx + cy) % 2 === 0;
        const h = over ? Math.sin((Math.PI * (y % k)) / k) : Math.sin((Math.PI * (x % k)) / k);
        H[i] = h * 0.7 + n2[i] * 0.3 + (kind === 'wrap' ? Math.sin((y / S) * TAU * 6) * 0.25 : 0);
        R[i] = 0.85 + n1[i] * 0.15;
      }
    strength = kind === 'wrap' ? 2.4 : 1.2;
  } else if (kind === 'panel') {
    E = new Float32Array(S * S);
    const rects = [];
    const split = (x0, y0, x1, y1, d) => {
      const w = x1 - x0,
        h = y1 - y0;
      if (d > 3 || (d > 1 && rnd() < 0.3) || Math.min(w, h) < S / 6) {
        rects.push({ x0, y0, x1, y1, glow: rnd() < 0.35 });
        return;
      }
      if (w > h ? rnd() < 0.75 : rnd() < 0.25) {
        const m = Math.round(x0 + w * (0.35 + rnd() * 0.3));
        split(x0, y0, m, y1, d + 1);
        split(m, y0, x1, y1, d + 1);
      } else {
        const m = Math.round(y0 + h * (0.35 + rnd() * 0.3));
        split(x0, y0, x1, m, d + 1);
        split(x0, m, x1, y1, d + 1);
      }
    };
    split(0, 0, S, S, 0);
    const sc = S / 256;
    for (const r of rects)
      for (let y = r.y0; y < r.y1; y++)
        for (let x = r.x0; x < r.x1; x++) {
          const i = y * S + x;
          const dd = Math.min(x - r.x0, r.x1 - 1 - x, y - r.y0, r.y1 - 1 - y);
          let h = smooth(1.2 * sc, 4.5 * sc, dd);
          // rivets near corners
          for (const [cx, cy] of [
            [r.x0 + 7 * sc, r.y0 + 7 * sc],
            [r.x1 - 7 * sc, r.y0 + 7 * sc],
            [r.x0 + 7 * sc, r.y1 - 7 * sc],
            [r.x1 - 7 * sc, r.y1 - 7 * sc],
          ]) {
            const rr = Math.hypot(x - cx, y - cy) / (2.6 * sc);
            if (rr < 1 && r.x1 - r.x0 > 30 * sc && r.y1 - r.y0 > 30 * sc) h += Math.sqrt(1 - rr * rr) * 0.35;
          }
          H[i] = h * 0.85 + n2[i] * 0.06 + n3[i] * 0.04;
          R[i] = 0.62 + n1[i] * 0.3 + (1 - smooth(0, 3 * sc, dd)) * 0.3;
          E[i] = r.glow ? 1 - smooth(0.4 * sc, 2.2 * sc, dd) : 0;
        }
    strength = 3.2;
  } else {
    // skin / default
    for (let i = 0; i < S * S; i++) {
      H[i] = n3[i] * 0.55 + n2[i] * 0.3 + n1[i] * 0.15;
      R[i] = 0.75 + n2[i] * 0.25;
    }
    strength = 0.9;
  }
  const out = {
    normal: toTex(normalCanvasFromHeight(H, S, strength * (S / 256))),
    rough: toTex(grayCanvas(R, S)),
    emissive: E ? toTex(grayCanvas(E, S), true) : null,
  };
  TEX.set(key, out);
  return out;
}

// =====================================================================================
// Materials
// =====================================================================================
/**
 * opts: { color, vertexSurf=true, roughness, metalness, detail: kind|null, normalScale, clearcoat, clearcoatRoughness,
 *         sheen, sheenColor, sheenRoughness, rim (color), rimPow, sss (color), emissive, emissiveIntensity,
 *         emissiveMap, map, side, quality, physical }
 */
export function heroMaterial(o = {}) {
  const q = o.quality ?? heroQuality();
  const vs = o.vertexSurf !== false;
  const phys = q !== 'low' && (o.clearcoat || o.sheen || o.physical);
  const M = phys ? THREE.MeshPhysicalMaterial : THREE.MeshStandardMaterial;
  const p = {
    color: o.color ?? 0xffffff,
    vertexColors: o.vertexColors ?? vs,
    roughness: vs ? 1 : (o.roughness ?? 0.6),
    metalness: vs ? 1 : (o.metalness ?? 0),
  };
  if (o.map) p.map = o.map;
  if (o.side) p.side = o.side;
  if (o.emissive !== undefined) {
    p.emissive = o.emissive;
    p.emissiveIntensity = o.emissiveIntensity ?? 1;
  }
  if (o.emissiveMap) p.emissiveMap = o.emissiveMap;
  if (o.detail) {
    const d = detailMaps(o.detail, q === 'low' ? 128 : 256);
    p.normalMap = d.normal;
    p.normalScale = new THREE.Vector2(o.normalScale ?? 0.6, o.normalScale ?? 0.6);
    if (q !== 'low') p.roughnessMap = d.rough;
    if (o.detailEmissive && d.emissive && !p.emissiveMap) p.emissiveMap = d.emissive;
  }
  if (phys) {
    if (o.clearcoat) {
      p.clearcoat = o.clearcoat;
      p.clearcoatRoughness = o.clearcoatRoughness ?? 0.18;
    }
    if (o.sheen) {
      p.sheen = o.sheen;
      p.sheenColor = new THREE.Color(o.sheenColor ?? 0xffffff);
      p.sheenRoughness = o.sheenRoughness ?? 0.5;
    }
  }
  const m = new M(p);
  m.userData.uniforms = {
    uRim: { value: new THREE.Color(o.rim ?? 0x000000) },
    uRimPow: { value: o.rimPow ?? 3 },
    uSss: { value: new THREE.Color(o.sss ?? 0x000000) },
  };
  patchMaterial(m, vs);
  return m;
}

function patchMaterial(m, vs) {
  const u = m.userData.uniforms;
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    if (vs) {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 surf;\nvarying vec4 vSurf;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurf = surf;');
    }
    let f = sh.fragmentShader.replace(
      '#include <common>',
      `#include <common>\n${vs ? 'varying vec4 vSurf;' : ''}\nuniform vec3 uRim;\nuniform float uRimPow;\nuniform vec3 uSss;`,
    );
    if (vs) {
      f = f.replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nroughnessFactor *= vSurf.x;\nmetalnessFactor *= vSurf.y;');
      f = f.replace(
        '#include <lights_physical_fragment>',
        `#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
material.clearcoat *= vSurf.z;
#endif
#ifdef USE_SHEEN
material.sheenColor *= vSurf.w;
#endif`,
      );
    }
    f = f.replace(
      '#include <opaque_fragment>',
      `{ float heroFr = 1.0 - saturate(dot(normal, normalize(vViewPosition)));
  outgoingLight += uRim * pow(heroFr, uRimPow) + uSss * diffuseColor.rgb * (0.35 + heroFr * heroFr); }
#include <opaque_fragment>`,
    );
    sh.fragmentShader = f;
  };
  m.customProgramCacheKey = () => 'heroMat' + (vs ? 'V' : 'N');
}

// =====================================================================================
// Geometry helpers
// =====================================================================================
const cr = (a, b, c, d, t) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t * t * t);
/** Catmull-Rom resample of profile rows [y, rx, rzFront, rzBack] by chord length (y, rx). */
function resample(rows, n) {
  const m = rows.length;
  const L = [0];
  for (let i = 1; i < m; i++) L[i] = L[i - 1] + Math.hypot(rows[i][0] - rows[i - 1][0], rows[i][1] - rows[i - 1][1]) + 1e-6;
  const out = [];
  let seg = 0;
  for (let k = 0; k < n; k++) {
    const t = (L[m - 1] * k) / (n - 1);
    while (seg < m - 2 && t > L[seg + 1]) seg++;
    const u = clamp((t - L[seg]) / (L[seg + 1] - L[seg]), 0, 1);
    const p0 = rows[Math.max(seg - 1, 0)],
      p1 = rows[seg],
      p2 = rows[seg + 1],
      p3 = rows[Math.min(seg + 2, m - 1)];
    out.push(p1.map((_, c) => (c === 0 ? cr(p0[c], p1[c], p2[c], p3[c], u) : Math.max(0, cr(p0[c], p1[c], p2[c], p3[c], u)))));
  }
  return out;
}
const normRow = (r, o) => [r[0], r[1] * (o.sx ?? 1), r[2] ?? r[1] * (o.sz ?? 1), r[3] ?? r[2] ?? r[1] * (o.sz ?? 1)];

/**
 * Sculpted tube around local Y. rows: [[y, r] | [y, rx, rzFront, rzBack], ...] (top->bottom or bottom->top).
 * opts: { segs, rings, sx, sz, deform(v, theta, y, sin, cos), tile, zones: [yBoundary...] }
 * theta = 0 faces +Z (front), increases toward +X.
 * Returns { geos: [geometry per zone], surf(theta, y, out) } — surf evaluates the deformed surface.
 */
export function tube(rows, o = {}) {
  const segs = o.segs ?? 16,
    rings = o.rings ?? 16,
    tile = o.tile ?? 0.22;
  const R = resample(
    rows.map((r) => normRow(r, o)),
    rings,
  );
  const W = segs + 1;
  const n = rings * W;
  const pos = new Float32Array(n * 3),
    uv = new Float32Array(n * 2);
  const v = new THREE.Vector3();
  let avgR = 0;
  for (const r of R) avgR += (r[1] + r[2]) * 0.5;
  avgR /= rings;
  const uvU = Math.max(1, Math.round((TAU * avgR) / tile));
  let len = 0;
  for (let i = 1; i < rings; i++) len += Math.hypot(R[i][0] - R[i - 1][0], R[i][1] - R[i - 1][1]);
  let acc = 0;
  for (let i = 0; i < rings; i++) {
    const [y, rx, rf, rb] = R[i];
    if (i > 0) acc += Math.hypot(R[i][0] - R[i - 1][0], R[i][1] - R[i - 1][1]);
    for (let j = 0; j <= segs; j++) {
      const th = (j / segs) * TAU;
      const s = Math.sin(th),
        c = Math.cos(th);
      v.set(s * rx, y, c * (c >= 0 ? rf : rb));
      o.deform?.(v, th, y, s, c);
      const k = i * W + j;
      pos[k * 3] = v.x;
      pos[k * 3 + 1] = v.y;
      pos[k * 3 + 2] = v.z;
      uv[k * 2] = (j / segs) * uvU;
      uv[k * 2 + 1] = acc / tile;
    }
  }
  const asc = R[rings - 1][0] > R[0][0];
  const idx = [];
  for (let i = 0; i < rings - 1; i++)
    for (let j = 0; j < segs; j++) {
      const a = i * W + j,
        b = a + 1,
        c = a + W,
        d = c + 1;
      if (asc) idx.push(a, b, c, b, d, c);
      else idx.push(a, c, b, b, c, d);
    }
  const full = new THREE.BufferGeometry();
  full.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  full.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  full.setIndex(idx);
  full.computeVertexNormals();
  const nr = full.attributes.normal.array;
  for (let i = 0; i < rings; i++) {
    const a = i * W * 3,
      b = (i * W + segs) * 3;
    const x = nr[a] + nr[b],
      y = nr[a + 1] + nr[b + 1],
      z = nr[a + 2] + nr[b + 2];
    const l = Math.hypot(x, y, z) || 1;
    nr[a] = nr[b] = x / l;
    nr[a + 1] = nr[b + 1] = y / l;
    nr[a + 2] = nr[b + 2] = z / l;
  }
  // split into zones (ring ranges) sharing boundary rings
  const cuts = o.zones ?? [];
  const ranges = [];
  let start = 0;
  for (const cy of cuts) {
    let end = start;
    while (end < rings - 1 && (asc ? R[end][0] < cy : R[end][0] > cy)) end++;
    if (end > start) ranges.push([start, end]);
    else ranges.push(null);
    start = end;
  }
  ranges.push(start < rings - 1 ? [start, rings - 1] : null);
  const geos = ranges.map((rg) => (rg ? sliceRings(full, rg[0], rg[1], W, segs, asc) : null));
  const surf = (th, y, out = new THREE.Vector3()) => {
    // linear interpolate resampled rings by y
    let i = 0;
    if (asc) while (i < rings - 2 && R[i + 1][0] < y) i++;
    else while (i < rings - 2 && R[i + 1][0] > y) i++;
    const a = R[i],
      b = R[i + 1];
    const t = clamp((y - a[0]) / (b[0] - a[0] || 1e-6), 0, 1);
    const rx = a[1] + (b[1] - a[1]) * t,
      rf = a[2] + (b[2] - a[2]) * t,
      rb = a[3] + (b[3] - a[3]) * t;
    const s = Math.sin(th),
      c = Math.cos(th);
    out.set(s * rx, y, c * (c >= 0 ? rf : rb));
    o.deform?.(out, th, y, s, c);
    return out;
  };
  return { geos, geo: geos.length === 1 ? geos[0] : null, surf, full };
}
function sliceRings(full, r0, r1, W, segs, asc) {
  const g = new THREE.BufferGeometry();
  const cnt = (r1 - r0 + 1) * W;
  for (const name of ['position', 'normal', 'uv']) {
    const a = full.attributes[name];
    g.setAttribute(name, new THREE.BufferAttribute(a.array.slice(r0 * W * a.itemSize, (r1 + 1) * W * a.itemSize), a.itemSize));
  }
  const idx = [];
  for (let i = 0; i < r1 - r0; i++)
    for (let j = 0; j < segs; j++) {
      const a = i * W + j,
        b = a + 1,
        c = a + W,
        d = c + 1;
      if (asc) idx.push(a, b, c, b, d, c);
      else idx.push(a, c, b, b, c, d);
    }
  g.setIndex(idx);
  g.userData.count = cnt;
  return g;
}

function edgeParams(Lm, bevel, interior) {
  const b = Math.min(bevel, Lm * 0.45);
  const pts = [0, Math.min(0.0015, b * 0.2), b * 0.35, b * 0.7, b];
  for (let i = 1; i < interior; i++) pts.push(b + ((Lm - 2 * b) * i) / interior);
  pts.push(Lm - b, Lm - b * 0.7, Lm - b * 0.35, Lm - Math.min(0.0015, b * 0.2), Lm);
  return pts.map((p) => p / Lm);
}

/**
 * Chamfered armour plate conforming to a surface fn surf(theta, y) (from tube().surf).
 * o: { y0, y1, a0, a1, thick, bevel, nu, nv, wrap, lift, profile(u,v)->scale of thickness }
 */
export function plate(surf, o) {
  const thick = o.thick ?? 0.014,
    bevel = o.bevel ?? 0.018,
    lift = o.lift ?? 0.004;
  const wrap = !!o.wrap;
  const a0 = wrap ? 0 : o.a0,
    a1 = wrap ? TAU : o.a1;
  const y0 = Math.min(o.y0, o.y1),
    y1 = Math.max(o.y0, o.y1);
  const H = y1 - y0;
  const midY = (y0 + y1) / 2;
  const tmp = new THREE.Vector3();
  const rMid = surf(Math.PI / 2, midY, tmp).x;
  const arcW = Math.abs(a1 - a0) * Math.max(0.03, rMid);
  const us = wrap ? Array.from({ length: (o.nu ?? 16) + 1 }, (_, i) => i / (o.nu ?? 16)) : edgeParams(arcW, bevel, o.nu ?? 4);
  const vs = edgeParams(H, bevel, o.nv ?? 3);
  const W = us.length;
  const pos = [],
    uv = [];
  const P = new THREE.Vector3(),
    Pa = new THREE.Vector3(),
    Pb = new THREE.Vector3(),
    N = new THREE.Vector3(),
    T1 = new THREE.Vector3(),
    T2 = new THREE.Vector3();
  const tile = o.tile ?? 0.22;
  for (let i = 0; i < vs.length; i++)
    for (let j = 0; j < W; j++) {
      const u = us[j],
        v = vs[i];
      const th = a0 + (a1 - a0) * u,
        y = y0 + H * v;
      surf(th, y, P);
      surf(th + 0.01, y, Pa);
      surf(th, y + 0.005, Pb);
      T1.subVectors(Pa, P);
      T2.subVectors(Pb, P);
      N.crossVectors(T1, T2).normalize();
      if (!(N.lengthSq() > 0.5)) N.set(Math.sin(th), 0, Math.cos(th));
      const eV = Math.min(v * H, (1 - v) * H);
      const eU = wrap ? Infinity : Math.min(u * arcW, (1 - u) * arcW);
      const e = Math.min(eU, eV);
      const prof = o.profile ? o.profile(u, v) : 1;
      const h = e <= 1e-6 ? lift : lift + thick * prof * (0.42 + 0.58 * smooth(0, bevel, e));
      pos.push(P.x + N.x * h, P.y + N.y * h, P.z + N.z * h);
      uv.push((u * arcW) / tile, (v * H) / tile);
    }
  const idx = [];
  for (let i = 0; i < vs.length - 1; i++)
    for (let j = 0; j < W - 1; j++) {
      const a = i * W + j,
        b = a + 1,
        c = a + W,
        d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Bend a flat (XY, facing +Z) geometry onto a surface: z += surface z at (x,y). back=true -> onto the back. */
export function conform(geo, surf, lift = 0.004, back = false) {
  const p = geo.attributes.position;
  const S = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i),
      y = p.getY(i),
      z = p.getZ(i);
    const rx = Math.max(0.01, surf(Math.PI / 2, y, S).x);
    let th = Math.asin(clamp(x / rx, -0.98, 0.98));
    for (let k = 0; k < 2; k++) {
      const sx = surf(back ? Math.PI - th : th, y, S).x;
      th += clamp((x - sx) / rx, -0.2, 0.2);
    }
    surf(back ? Math.PI - th : th, y, S);
    p.setXYZ(i, x, y, back ? S.z - lift - z : S.z + lift + z);
  }
  geo.computeVertexNormals();
  return geo;
}

export function rbox(w, h, d, r = 0.015, segs = 2) {
  return new RoundedBoxGeometry(w, h, d, segs, Math.min(r, w / 2 - 1e-4, h / 2 - 1e-4, d / 2 - 1e-4));
}
export function ellipsoid(rx, ry, rz, ws = 12, hs = 9) {
  return new THREE.SphereGeometry(1, ws, hs).scale(rx, ry, rz);
}
/** Bevelled extrusion of a 2D shape (emblems, fins). */
export function bevelShape(shape, depth = 0.01, bevel = 0.004, curveSegments = 6) {
  const g = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.8, bevelSegments: 2, curveSegments });
  g.translate(0, 0, -depth / 2);
  return g;
}
export function xf(geo, { p = [0, 0, 0], r = [0, 0, 0], s = [1, 1, 1] } = {}) {
  const m = new THREE.Matrix4().compose(new THREE.Vector3(...p), new THREE.Quaternion().setFromEuler(new THREE.Euler(...r)), new THREE.Vector3(...s));
  geo.applyMatrix4(m);
  return geo;
}
export function mirrorX(geo) {
  const g = geo.clone();
  g.scale(-1, 1, 1);
  const idx = g.index.array;
  for (let i = 0; i < idx.length; i += 3) {
    const t = idx[i + 1];
    idx[i + 1] = idx[i + 2];
    idx[i + 2] = t;
  }
  g.index.needsUpdate = true;
  return g;
}
export function mirrorSurf(surf) {
  return (th, y, out = new THREE.Vector3()) => {
    surf(-th, y, out);
    out.x = -out.x;
    return out;
  };
}

function prep(geo) {
  if (!geo.index) {
    const n = geo.attributes.position.count;
    const a = new (n > 65535 ? Uint32Array : Uint16Array)(n);
    for (let i = 0; i < n; i++) a[i] = i;
    geo.setIndex(new THREE.BufferAttribute(a, 1));
  }
  for (const k of Object.keys(geo.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') geo.deleteAttribute(k);
  if (!geo.attributes.normal) geo.computeVertexNormals();
  if (!geo.attributes.uv) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 2), 2));
  geo.morphAttributes = {};
  geo.clearGroups();
  return geo;
}

/** SkinnedMesh that re-targets its skeleton to cloned bones when the model group is cloned (Volt afterimages). */
class HeroSkinnedMesh extends THREE.SkinnedMesh {
  copy(src, recursive) {
    super.copy(src, recursive);
    this._rebindFrom = src.skeleton;
    return this;
  }
  updateMatrixWorld(force) {
    super.updateMatrixWorld(force);
    if (!this._rebindFrom) return;
    let root = this;
    while (root.parent && !root.userData.heroRoot) root = root.parent;
    if (!root.userData.heroRoot) return;
    const map = new Map();
    root.traverse((o) => {
      if (o.isBone) map.set(o.name, o);
    });
    const sk = this._rebindFrom;
    const bones = sk.bones.map((b) => map.get(b.name));
    if (bones.every(Boolean)) {
      this.bind(new THREE.Skeleton(bones, sk.boneInverses), this.bindMatrix);
      this._rebindFrom = null;
    }
  }
}

// =====================================================================================
// Secondary motion: inertial angular spring driven by the bone's world acceleration
// =====================================================================================
const _jv = new THREE.Vector3();
const _jq = new THREE.Quaternion();
export class Jiggle {
  /** o: { k (stiffness), c (damping), gx, gz (gain per m/s^2 on local z / x accel), gy (position bounce), max } */
  constructor(bone, o = {}) {
    this.bone = bone;
    this.o = { k: 140, c: 9, gx: 0.012, gz: 0.012, gy: 0, max: 0.6, ...o };
    this.rest = bone.rotation.clone();
    this.restP = bone.position.clone();
    this.prev = null;
    this.vel = new THREE.Vector3();
    this.acc = new THREE.Vector3();
    this.a = [0, 0, 0]; // x, z, y-pos
    this.v = [0, 0, 0];
  }
  update(dt) {
    if (dt <= 0) return;
    const b = this.bone;
    b.parent.updateWorldMatrix(true, false);
    const wp = _jv.copy(this.restP).applyMatrix4(b.parent.matrixWorld);
    if (!this.prev) {
      this.prev = wp.clone();
      return;
    }
    const nv = wp.clone().sub(this.prev).divideScalar(dt);
    this.prev.copy(wp);
    if (nv.lengthSq() > 4e4) {
      this.vel.set(0, 0, 0);
      return;
    }
    const acc = nv.clone().sub(this.vel).divideScalar(dt);
    this.vel.copy(nv);
    acc.y += 9.81 * (this.o.grav ?? 0);
    this.acc.lerp(acc, damp(25, dt));
    b.parent.getWorldQuaternion(_jq).invert();
    const la = this.acc.clone().applyQuaternion(_jq);
    const o = this.o;
    const f = [o.gx * la.z, -o.gz * la.x, -o.gy * la.y];
    const steps = dt > 1 / 50 ? 2 : 1,
      h = dt / steps;
    for (let s = 0; s < steps; s++)
      for (let i = 0; i < 3; i++) {
        this.v[i] += (-o.k * this.a[i] - o.c * this.v[i] + f[i] * o.k) * h;
        this.a[i] = clamp(this.a[i] + this.v[i] * h, -o.max, o.max);
      }
    b.rotation.x = this.rest.x + this.a[0];
    b.rotation.z = this.rest.z + this.a[1];
    b.position.y = this.restP.y + this.a[2] * 0.05;
  }
}

// =====================================================================================
// Animation channels
// =====================================================================================
const ABONES = ['hips', 'torso', 'chest', 'neck', 'head', 'armL', 'armR', 'foreL', 'foreR', 'handL', 'handR', 'legL', 'legR', 'shinL', 'shinR', 'footL', 'footR'];
export const CH = {};
let _nch = 0;
for (const b of ABONES) for (const a of 'xyz') CH[b + '.' + a] = _nch++;
CH.hipsPY = _nch++;
CH.hipsPX = _nch++;
CH.hipsPZ = _nch++;
const NCH = _nch;
/** Compile a sparse pose { 'armR.x': -1.6, ... } */
export function compilePose(obj) {
  const keys = Object.keys(obj).filter((k) => k in CH);
  return { idx: Int16Array.from(keys.map((k) => CH[k])), val: Float32Array.from(keys.map((k) => obj[k])) };
}

const STYLE = {
  speedScale: 1, // effective gait speed multiplier (heavy heroes < 1)
  cadence: 1,
  stride: 1,
  armSwing: 1,
  bounce: 1,
  lean: 1,
  hunch: 0,
  stance: 0.05,
  armOut: 0.12,
  breath: 1,
  bank: 1,
  roll: 0.02,
  heavy: 0,
  fidgets: ['look', 'shoulders', 'shift', 'fists', 'neck'],
};

const WALK = { leg: 0.42, knee: 0.8, kneeStance: 0.1, arm: 0.32, fore: -0.22, foreSwing: -0.25, bob: 0.022, bobBase: -0.012, lean: 0.03, hipLean: 0.02, twist: 0.12, sway: 0.022, toe: 0.3, roll: 1 };
const RUN = { leg: 0.85, knee: 1.4, kneeStance: 0.25, arm: 0.75, fore: -1.25, foreSwing: -0.25, bob: -0.035, bobBase: -0.05, lean: 0.12, hipLean: 0.08, twist: 0.18, sway: 0.01, toe: 0.5, roll: 0.6 };
const SPRINT = { leg: 1.1, knee: 1.9, kneeStance: 0.3, arm: 1.05, fore: -1.45, foreSwing: -0.15, bob: -0.045, bobBase: -0.075, lean: 0.26, hipLean: 0.14, twist: 0.22, sway: 0, toe: 0.6, roll: 0.3 };

const FIDGETS = {
  look: { dur: 2.4, pose: { 'head.y': 0.6, 'neck.y': 0.18, 'head.x': 0.05 }, mirror: true },
  shoulders: { dur: 1.8, pose: { 'armL.z': -0.12, 'armR.z': 0.12, 'torso.x': -0.07, 'neck.x': 0.06, 'hipsPY': 0.006 } },
  shift: { dur: 3.2, pose: { hipsPX: 0.035, 'hips.z': -0.05, 'torso.z': 0.06, 'legL.z': -0.04, 'legR.z': -0.05, 'shinR.x': 0.12 }, mirror: true },
  fists: { dur: 1.3, pose: { 'foreL.x': -0.35, 'foreR.x': -0.35, 'handL.z': 0.25, 'handR.z': -0.25, 'handL.x': -0.2, 'handR.x': -0.2 } },
  neck: { dur: 1.6, pose: { 'neck.z': 0.22, 'head.z': 0.08, 'neck.x': 0.06 }, mirror: true },
};

const _v = new THREE.Vector3(),
  _v2 = new THREE.Vector3(),
  _o = new THREE.Vector3(),
  _down = new THREE.Vector3(0, -1, 0),
  _q = new THREE.Quaternion();

// =====================================================================================
// HeroModel
// =====================================================================================
export class HeroModel {
  /**
   * @param palette { suit, accent, skin, hair, emissive, metal }
   * @param body    proportion / zone overrides (see _defaultBody)
   */
  constructor(palette = {}, body = {}) {
    this.quality = heroQuality();
    this.palette = palette;
    this.style = { ...STYLE };
    const g = new THREE.Group();
    g.userData.heroRoot = true;
    const root = new THREE.Object3D();
    root.name = 'heroRootPivot';
    g.add(root);
    this.group = g;
    this.root = root;
    this.boneList = [];
    this.pieces = [];
    this.disposables = [];
    this.springs = [];
    this.poseLib = new Map();
    this.act = new Map();
    this._req = new Set();
    this.time = 0;
    this.phase = 0;
    this.pose = null;
    this.squashAmount = 0;
    this.ikEnabled = true;
    this._finished = false;

    const B = (this.body = this._defaultBody(palette, body));
    this.matSpec = this._defaultMaterials(palette);
    this._buildSkeleton(B);
    this._buildBody(B);
    this._initAnim();
    if (new.target === HeroModel) this.finish();
  }

  // ------------------------------------------------------------------ configuration
  _defaultBody(pal, o) {
    const suit = pal.suit ?? 0x2244aa,
      accent = pal.accent ?? 0xcc2222,
      skin = pal.skin ?? 0xd8a27c;
    const B = {
      hipsY: 0.96,
      thigh: 0.45,
      shin: 0.41,
      ankleH: 0.08,
      upperArm: 0.31,
      forearm: 0.28,
      shoulderX: 0.235,
      shoulderY: 0.555,
      neckY: 0.68,
      hipX: 0.1,
      chest: 1,
      waist: 1,
      hipsW: 1,
      armBulk: 1,
      legBulk: 1,
      neckBulk: 1,
      headScale: 1,
      handScale: 1,
      footScale: 1,
      muscle: 1,
      face: true,
      eyes: { iris: 0x3a6fb0, glow: 0 },
      hair: pal.hair !== undefined ? { color: pal.hair, style: 'swept' } : null,
      zones: {
        torso: [{ m: 'cloth', c: suit, s: SURF.fabric }],
        arm: [{ m: 'cloth', c: suit, s: SURF.fabric, until: -0.34 }, { m: 'hard', c: accent, s: SURF.satin }],
        leg: [{ m: 'cloth', c: suit, s: SURF.fabric, until: -0.62 }, { m: 'hard', c: accent, s: SURF.satin }],
        neck: [{ m: 'skin', c: skin, s: SURF.skin }],
        head: [{ m: 'skin', c: skin, s: SURF.skin }],
        hand: { m: 'hard', c: accent, s: SURF.satin },
        foot: { m: 'hard', c: accent, s: SURF.satin },
      },
      ...o,
    };
    if (o.zones) B.zones = { ...this._zonesDefault(B, suit, accent, skin), ...o.zones };
    B.skinColor = skin;
    return B;
  }
  _zonesDefault(B, suit, accent, skin) {
    return {
      torso: [{ m: 'cloth', c: suit, s: SURF.fabric }],
      arm: [{ m: 'cloth', c: suit, s: SURF.fabric }],
      leg: [{ m: 'cloth', c: suit, s: SURF.fabric }],
      neck: [{ m: 'skin', c: skin, s: SURF.skin }],
      head: [{ m: 'skin', c: skin, s: SURF.skin }],
      hand: { m: 'hard', c: accent, s: SURF.satin },
      foot: { m: 'hard', c: accent, s: SURF.satin },
    };
  }
  _defaultMaterials(pal) {
    return {
      cloth: { detail: 'hex', normalScale: 0.55, sheen: 1, sheenColor: 0xbfd0ff, sheenRoughness: 0.45, rim: 0x101a30 },
      hard: { detail: 'panel', normalScale: 0.35, clearcoat: 1, clearcoatRoughness: 0.12, rim: 0x121620 },
      skin: { detail: 'skin', normalScale: 0.2, sheen: 1, sheenColor: 0xff8f70, sheenRoughness: 0.7, sss: 0x2a0a04, rim: 0x1a0c08 },
      iris: { vertexSurf: false, roughness: 0.2, emissive: pal.emissive ?? 0x3a6fb0, emissiveIntensity: 0.6 },
      glow: pal.emissive !== undefined ? { vertexSurf: false, color: pal.emissive, emissive: pal.emissive, emissiveIntensity: 2 } : null,
    };
  }

  // ------------------------------------------------------------------ skeleton
  addBone(name, parent, x = 0, y = 0, z = 0) {
    const b = new THREE.Bone();
    b.name = 'hb_' + name;
    b.position.set(x, y, z);
    (typeof parent === 'string' ? this.parts[parent] : parent).add(b);
    this.boneList.push(b);
    this.bones[name] = b;
    return b;
  }
  _buildSkeleton(B) {
    this.parts = {};
    this.bones = this.parts;
    const hips = new THREE.Bone();
    hips.name = 'hb_hips';
    hips.position.set(0, B.hipsY, 0);
    this.root.add(hips);
    this.boneList.push(hips);
    this.parts.hips = hips;
    this.addBone('torso', 'hips', 0, 0.05, 0);
    this.addBone('chest', 'torso', 0, 0.3, 0);
    this.addBone('neck', 'torso', 0, B.neckY, 0.005);
    this.addBone('head', 'neck', 0, 0.1 * B.headScale, 0.01);
    for (const [sd, sx] of [
      ['L', -1],
      ['R', 1],
    ]) {
      this.addBone('arm' + sd, 'torso', sx * B.shoulderX, B.shoulderY, -0.005);
      this.addBone('fore' + sd, 'arm' + sd, 0, -B.upperArm, 0);
      this.addBone('hand' + sd, 'fore' + sd, 0, -B.forearm, 0);
      this.addBone('leg' + sd, 'hips', sx * B.hipX, -0.03, 0);
      this.addBone('shin' + sd, 'leg' + sd, 0, -B.thigh, 0);
      this.addBone('foot' + sd, 'shin' + sd, 0, -B.shin, 0);
    }
  }

  /** Register a piece of geometry (in `bone` local space) for the merged skinned body. */
  add(bone, geo, { m = 'cloth', c = 0xffffff, s = SURF.fabric, blend = null } = {}) {
    if (!geo) return null;
    const b = typeof bone === 'string' ? this.parts[bone] : bone;
    const piece = { bone: b, geo: prep(geo), m, c: new THREE.Color(c), s, blend };
    this.pieces.push(piece);
    return piece;
  }
  /** Same piece on both sides; geometry built for the LEFT side (x<0) is mirrored for the right. */
  addPair(boneBase, geoL, opts = {}, blendFn = null) {
    this.add(boneBase + 'L', geoL, { ...opts, blend: blendFn ? blendFn('L') : opts.blend });
    this.add(boneBase + 'R', mirrorX(geoL), { ...opts, blend: blendFn ? blendFn('R') : opts.blend });
  }
  /** Add a tube with zones -> pieces. zones: [{m,c,s,until}] */
  addZoned(bone, t, zones, blend) {
    t.geos.forEach((g, i) => {
      const z = zones[Math.min(i, zones.length - 1)];
      if (g) this.add(bone, g, { m: z.m, c: z.c, s: z.s, blend });
    });
  }

  get segQ() {
    return this.quality === 'low' ? 0.7 : this.quality === 'high' ? 1.3 : 1;
  }
  seg(n) {
    return Math.max(6, Math.round(n * this.segQ));
  }

  // ------------------------------------------------------------------ body sculpt
  _buildBody(B) {
    const Z = B.zones;
    const mu = B.muscle;
    const ch = B.chest,
      wa = B.waist,
      hw = B.hipsW;
    this.shape = {};
    // ---- torso (torso-local, bottom -> top) ----
    const torsoRows = [
      [-0.205, 0.02 * hw, 0.02, 0.02],
      [-0.18, 0.1 * hw, 0.075, 0.085],
      [-0.11, 0.16 * hw, 0.1, 0.122],
      [-0.02, 0.162 * hw, 0.1, 0.112],
      [0.07, 0.145 * wa, 0.098 * wa, 0.095 * wa],
      [0.18, 0.158 * ch, 0.112 * ch, 0.1 * ch],
      [0.3, 0.185 * ch, 0.135 * ch, 0.112 * ch],
      [0.41, 0.202 * ch, 0.145 * ch, 0.12 * ch],
      [0.5, 0.205 * ch, 0.132 * ch, 0.122 * ch],
      [0.565, 0.188 * ch, 0.11 * ch, 0.118 * ch],
      [0.625, 0.135 * ch, 0.08, 0.095],
      [B.neckY - 0.005, 0.07 * B.neckBulk, 0.062, 0.07],
      [B.neckY + 0.03, 0.058 * B.neckBulk, 0.055, 0.058],
    ];
    const torsoDeform = (v, th, y, s, c) => {
      // pecs (two lobes), sternum groove, abs, lats, scapulae, glutes
      const pec = gauss(y, 0.415, 0.065) * (gauss(th, 0.5, 0.33) + gauss(th, -0.5, 0.33) + gauss(th, TAU - 0.5, 0.33));
      v.z += 0.026 * mu * ch * pec * Math.max(0, c);
      if (c > 0) {
        v.z -= 0.006 * mu * gauss(s, 0, 0.06) * smooth(0.2, 0.32, y) * (1 - smooth(0.5, 0.56, y));
        const abs = smooth(0.0, 0.06, y) * (1 - smooth(0.25, 0.3, y)) * gauss(s, 0, 0.3);
        v.z += 0.006 * mu * abs * (0.5 + 0.5 * Math.cos(((y - 0.02) / 0.075) * TAU)) * c;
        v.z -= 0.004 * mu * abs * gauss(s, 0, 0.05);
      } else {
        const glute = gauss(y, -0.1, 0.055) * gauss(Math.abs(s), 0.45, 0.3);
        v.z -= 0.022 * mu * hw * glute * -c;
        v.z -= 0.008 * mu * gauss(y, 0.45, 0.06) * gauss(Math.abs(s), 0.5, 0.2) * -c;
        v.z += 0.005 * gauss(s, 0, 0.08) * gauss(y, 0.3, 0.15); // spine groove
      }
      v.x *= 1 + 0.07 * mu * ch * gauss(y, 0.38, 0.08) * smooth(0.3, 0.9, -c + 0.3);
    };
    const torso = tube(torsoRows, { segs: this.seg(24), rings: this.seg(30), deform: torsoDeform, zones: Z.torso.slice(0, -1).map((z) => z.until) });
    this.shape.torso = torso.surf;
    this.addZoned('torso', torso, Z.torso, [
      { to: 'hips', a: 0.03, b: -0.07 },
      { to: 'chest', a: 0.2, b: 0.32, max: 0.85 },
      { to: 'neck', a: B.neckY - 0.06, b: B.neckY + 0.01, max: 0.8 },
    ]);
    // ---- neck ----
    const nb = B.neckBulk;
    const neck = tube(
      [
        [-0.07, 0.07 * nb, 0.06 * nb, 0.072 * nb],
        [0.0, 0.058 * nb, 0.056 * nb, 0.06 * nb],
        [0.07, 0.054 * nb, 0.052 * nb, 0.056 * nb],
        [0.13 * B.headScale, 0.05 * nb, 0.05 * nb, 0.05 * nb],
      ],
      { segs: this.seg(12), rings: this.seg(6), zones: Z.neck.slice(0, -1).map((z) => z.until) },
    );
    this.addZoned('neck', neck, Z.neck, [
      { to: 'torso', a: -0.01, b: -0.06 },
      { to: 'head', a: 0.07, b: 0.12 },
    ]);
    // ---- head ----
    if (B.headGeo !== false) this._buildHead(B);
    // ---- arms ----
    const U = B.upperArm,
      F = B.forearm,
      ab = B.armBulk;
    const armRows = [
      [0.07, 0.02 * ab],
      [0.05, 0.062 * ab],
      [0.0, 0.074 * ab],
      [-0.09, 0.072 * ab],
      [-0.17, 0.069 * ab],
      [-U + 0.06, 0.058 * ab],
      [-U, 0.052 * ab],
      [-U - 0.05, 0.06 * ab],
      [-U - 0.12, 0.055 * ab],
      [-U - F + 0.04, 0.041 * ab],
      [-U - F, 0.037 * ab],
      [-U - F - 0.015, 0.03 * ab],
    ];
    const armDeform = (side) => (v, th, y, s, c) => {
      if (c > 0) v.z += 0.014 * mu * ab * gauss(y, -0.15, 0.06) * c * c * c;
      else v.z -= 0.012 * mu * ab * gauss(y, -0.12, 0.07) * c * c;
      if (s * side > 0) v.x += side * 0.01 * mu * ab * gauss(y, -U - 0.07, 0.05) * s * s;
    };
    const armL = tube(armRows, { segs: this.seg(14), rings: this.seg(26), sx: 0.92, sz: 1, deform: armDeform(-1), zones: Z.arm.slice(0, -1).map((z) => z.until) });
    this.shape.armL = armL.surf;
    this.shape.armR = mirrorSurf(armL.surf);
    const armBlend = (sd) => [
      { to: 'torso', a: -0.01, b: 0.07, max: 0.55 },
      { to: 'fore' + sd, a: -U + 0.045, b: -U - 0.045 },
      { to: 'hand' + sd, a: -U - F + 0.02, b: -U - F - 0.012 },
    ];
    armL.geos.forEach((g, i) => {
      if (!g) return;
      const z = Z.arm[Math.min(i, Z.arm.length - 1)];
      this.addPair('arm', g, { m: z.m, c: z.c, s: z.s }, armBlend);
    });
    // deltoid
    const dl = xf(ellipsoid(0.085 * ab * ch, 0.112 * ab, 0.09 * ab, this.seg(12), this.seg(9)), { p: [-0.014, -0.03, 0] });
    const z0 = Z.arm[0];
    this.addPair('arm', dl, { m: z0.m, c: z0.c, s: z0.s }, () => [{ to: 'torso', a: -0.02, b: 0.07, max: 0.5 }]);
    // ---- hands (fists) ----
    const hs = B.handScale;
    const fist = mergeGeometries([
      prep(xf(rbox(0.07 * hs, 0.095 * hs, 0.098 * hs, 0.022 * hs, 2), { p: [0, -0.05 * hs, 0.004] })),
      prep(xf(rbox(0.026 * hs, 0.06 * hs, 0.03 * hs, 0.012 * hs, 2), { p: [0.03 * hs, -0.04 * hs, 0.045 * hs], r: [0, 0, 0.35] })),
      prep(xf(rbox(0.074 * hs, 0.022 * hs, 0.09 * hs, 0.01 * hs, 1), { p: [-0.004, -0.096 * hs, 0.004] })),
    ]);
    const hz = Z.hand;
    if (hz) this.addPair('hand', fist, { m: hz.m, c: hz.c, s: hz.s });
    // ---- legs ----
    const T = B.thigh,
      S = B.shin,
      lb = B.legBulk;
    const legRows = [
      [0.1, 0.03 * lb],
      [0.075, 0.088 * lb],
      [0.0, 0.1 * lb],
      [-0.12, 0.096 * lb],
      [-0.25, 0.086 * lb],
      [-T + 0.07, 0.068 * lb],
      [-T, 0.061 * lb],
      [-T - 0.08, 0.064 * lb],
      [-T - 0.15, 0.064 * lb],
      [-T - 0.27, 0.05 * lb],
      [-T - S + 0.04, 0.041 * lb],
      [-T - S, 0.039 * lb],
      [-T - S - 0.025, 0.03 * lb],
    ];
    const legDeform = (side) => (v, th, y, s, c) => {
      if (c > 0) v.z += 0.014 * mu * lb * gauss(y, -0.17, 0.09) * c * c;
      if (s * side > 0) v.x += side * 0.008 * mu * lb * gauss(y, -0.2, 0.1) * s * s;
      if (c < 0) v.z -= 0.022 * mu * lb * gauss(y, -T - 0.12, 0.055) * c * c;
      if (c > 0) v.z += 0.006 * gauss(y, -T + 0.01, 0.025) * c * c * c; // kneecap
    };
    const legL = tube(legRows, { segs: this.seg(16), rings: this.seg(30), sx: 0.95, sz: 1, deform: legDeform(-1), zones: Z.leg.slice(0, -1).map((z) => z.until) });
    this.shape.legL = legL.surf;
    this.shape.legR = mirrorSurf(legL.surf);
    const legBlend = (sd) => [
      { to: 'hips', a: -0.02, b: 0.08, max: 0.6 },
      { to: 'shin' + sd, a: -T + 0.05, b: -T - 0.05 },
      { to: 'foot' + sd, a: -T - S + 0.03, b: -T - S - 0.02 },
    ];
    legL.geos.forEach((g, i) => {
      if (!g) return;
      const z = Z.leg[Math.min(i, Z.leg.length - 1)];
      this.addPair('leg', g, { m: z.m, c: z.c, s: z.s }, legBlend);
    });
    // ---- feet ----
    const fs = B.footScale;
    const ah = B.ankleH;
    const foot = rbox(0.098 * fs, ah + 0.012, 0.25 * fs, 0.03, 2);
    foot.translate(0, -ah + (ah + 0.012) / 2, 0.06 * fs);
    const fp = foot.attributes.position;
    for (let i = 0; i < fp.count; i++) {
      const z = fp.getZ(i),
        y = fp.getY(i);
      const t = smooth(0.05, 0.19 * fs, z);
      if (y > -ah + 0.02) fp.setY(i, y - t * (y + ah - 0.02) * 0.55);
      fp.setX(i, fp.getX(i) * (1 - t * 0.15));
    }
    foot.computeVertexNormals();
    const fz = Z.foot;
    if (fz) this.addPair('foot', foot, { m: fz.m, c: fz.c, s: fz.s }, () => [{ to: 'shin' + 'X', a: 0.0, b: 0.02 }].slice(0, 0));
  }

  _buildHead(B) {
    const hs = B.headScale;
    const face = B.face;
    const rows = [
      [-0.095, 0.012, 0.012, 0.01],
      [-0.088, 0.04, 0.07, 0.03],
      [-0.062, 0.066, 0.088, 0.058],
      [-0.022, 0.08, 0.096, 0.086],
      [0.02, 0.087, 0.1, 0.1],
      [0.062, 0.09, 0.096, 0.107],
      [0.11, 0.086, 0.084, 0.104],
      [0.145, 0.064, 0.06, 0.08],
      [0.168, 0.016, 0.016, 0.02],
    ].map((r) => r.map((x) => x * hs));
    const H = (y) => y / hs;
    const deform = (v, th, y, s, c) => {
      const yy = H(y);
      if (!face) return;
      if (c > 0) {
        v.z += 0.022 * hs * gauss(s, 0, 0.09) * smooth(0.035, -0.012, yy) * smooth(-0.035, -0.02, yy) * c; // nose
        v.z += 0.008 * hs * gauss(yy, 0.048, 0.012) * gauss(Math.abs(s), 0.32, 0.22); // brow
        v.z -= 0.011 * hs * gauss(yy, 0.024, 0.014) * gauss(Math.abs(s), 0.36, 0.11); // sockets
        v.z += 0.008 * hs * gauss(yy, -0.074, 0.014) * gauss(s, 0, 0.22); // chin
        v.z += 0.004 * hs * gauss(yy, -0.045, 0.006) * gauss(s, 0, 0.18); // lips
        v.x *= 1 + 0.06 * gauss(yy, -0.005, 0.02) * gauss(Math.abs(s), 0.8, 0.2); // cheekbones
        v.x *= 1 - 0.08 * smooth(-0.04, -0.085, yy) * (B.jaw ?? 0); // narrower jaw
      }
      v.z += 0.012 * hs;
    };
    const head = tube(rows, { segs: this.seg(22), rings: this.seg(20), deform, zones: B.zones.head.slice(0, -1).map((z) => z.until) });
    this.shape.head = head.surf;
    this.addZoned('head', head, B.zones.head, [{ to: 'neck', a: -0.06 * hs, b: -0.1 * hs, max: 0.5 }]);
    if (!face) return;
    const skinZ = B.zones.head[B.zones.head.length - 1];
    // ears
    const ear = xf(ellipsoid(0.012 * hs, 0.03 * hs, 0.02 * hs, 8, 6), { p: [-0.088 * hs, 0.012 * hs, 0.0] });
    this.addPair('head', ear, { m: skinZ.m, c: skinZ.c, s: skinZ.s });
    // eyes: sclera in skin material (glossy), iris discs in emissive 'iris' material
    if (B.eyes) {
      const ey = 0.024 * hs,
        ex = 0.034 * hs;
      const ez = head.surf(0.36, ey).z - 0.006 * hs;
      const scl = xf(ellipsoid(0.0145 * hs, 0.011 * hs, 0.01 * hs, 10, 8), { p: [-ex, ey, ez] });
      this.addPair('head', scl, { m: skinZ.m, c: 0xf2efe8, s: SURF.eye });
      const iris = xf(new THREE.CircleGeometry(0.0072 * hs, 12), { p: [-ex, ey, ez + 0.0098 * hs] });
      this.addPair('head', iris, { m: 'iris', c: 0xffffff, s: SURF.eye });
      this.eyePos = new THREE.Vector3(0, ey, ez + 0.012 * hs);
    }
    if (B.hair) this._buildHair(B, head.surf);
  }

  _buildHair(B, surf) {
    const hs = B.headScale;
    const h = B.hair;
    const tmp = new THREE.Vector3();
    const t = tube(
      [
        [-0.02, 0.09, 0.08, 0.108],
        [0.03, 0.095, 0.1, 0.114],
        [0.09, 0.094, 0.096, 0.112],
        [0.14, 0.074, 0.075, 0.09],
        [0.178, 0.03, 0.03, 0.04],
        [0.185, 0.004, 0.004, 0.004],
      ].map((r) => r.map((x) => x * hs)),
      {
        segs: this.seg(20),
        rings: this.seg(12),
        deform: (v, th, y, s, c) => {
          const yy = y / hs;
          // hairline: in front the hair starts high; pull lower-front verts inside the skull
          const hairline = 0.075 + 0.04 * Math.max(0, c) - 0.09 * Math.max(0, -c) - (h.sideburns ? 0.03 * Math.abs(s) * Math.max(0, c) : 0);
          const inside = 1 - smooth(hairline - 0.025, hairline + 0.01, yy);
          const sk = surf(th, Math.min(y, 0.16 * hs), tmp);
          const shell = 1 + 0.06 * (1 - inside) + (h.volume ?? 0.05) * smooth(0.06, 0.14, yy) * (0.6 + 0.4 * -c);
          const r = Math.hypot(sk.x, sk.z) * (inside > 0.5 ? 0.9 : shell);
          const a = Math.atan2(sk.x, sk.z);
          v.x = Math.sin(a) * r;
          v.z = Math.cos(a) * r;
          // swept back: push crown backwards a bit
          v.z -= 0.012 * hs * smooth(0.08, 0.17, yy);
          v.y += 0.008 * hs * smooth(0.05, 0.14, yy) * Math.max(0, c);
        },
      },
    );
    this.add('head', t.geos[0], { m: h.m ?? 'cloth', c: h.color, s: SURF.hair });
  }

  // ------------------------------------------------------------------ finish: build skinned meshes
  _makeMaterials() {
    this.mats = {};
    for (const [k, spec] of Object.entries(this.matSpec)) {
      if (!spec) continue;
      const m = spec.isMaterial ? spec : heroMaterial({ quality: this.quality, ...spec });
      this.mats[k] = m;
      this.disposables.push(m);
    }
    // legacy aliases used by power code
    this.materials = this.mats;
    if (!this.mats.suit) this.mats.suit = this.mats.cloth;
    if (!this.mats.accent) this.mats.accent = this.mats.hard;
  }

  finish() {
    if (this._finished) return;
    this._finished = true;
    this._makeMaterials();
    const g = this.group;
    g.updateMatrixWorld(true);
    const inv = g.matrixWorld.clone().invert();
    const boneIdx = new Map(this.boneList.map((b, i) => [b, i]));
    const byMat = new Map();
    const m4 = new THREE.Matrix4();
    for (const pc of this.pieces) {
      const geo = pc.geo;
      const n = geo.attributes.position.count;
      const si = new Uint16Array(n * 4),
        sw = new Float32Array(n * 4),
        col = new Float32Array(n * 3),
        sf = new Float32Array(n * 4);
      const p = geo.attributes.position;
      const bi = boneIdx.get(pc.bone) ?? 0;
      const blends = (pc.blend ?? [])
        .map((b) => ({ ...b, bone: typeof b.to === 'string' ? this.parts[b.to] : b.to }))
        .filter((b) => b.bone && boneIdx.has(b.bone));
      for (let i = 0; i < n; i++) {
        const y = p.getY(i);
        let rest = 1;
        const ws = [];
        for (const b of blends) {
          const w = smooth(b.a, b.b, y) * (b.max ?? 1);
          if (w > 1e-3) ws.push([boneIdx.get(b.bone), w]);
        }
        let tot = 0;
        for (const w of ws) tot += w[1];
        if (tot > 1) for (const w of ws) w[1] /= tot;
        tot = Math.min(tot, 1);
        rest = 1 - tot;
        si[i * 4] = bi;
        sw[i * 4] = rest;
        for (let k = 0; k < Math.min(3, ws.length); k++) {
          si[i * 4 + 1 + k] = ws[k][0];
          sw[i * 4 + 1 + k] = ws[k][1];
        }
        col[i * 3] = pc.c.r;
        col[i * 3 + 1] = pc.c.g;
        col[i * 3 + 2] = pc.c.b;
        sf[i * 4] = pc.s[0];
        sf[i * 4 + 1] = pc.s[1];
        sf[i * 4 + 2] = pc.s[2];
        sf[i * 4 + 3] = pc.s[3];
      }
      m4.multiplyMatrices(inv, pc.bone.matrixWorld);
      geo.applyMatrix4(m4);
      geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
      geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      geo.setAttribute('surf', new THREE.Float32BufferAttribute(sf, 4));
      if (!byMat.has(pc.m)) byMat.set(pc.m, []);
      byMat.get(pc.m).push(geo);
    }
    this.skeleton = new THREE.Skeleton(this.boneList);
    this.meshes = {};
    for (const [mk, geos] of byMat) {
      const mat = this.mats[mk];
      if (!mat) {
        console.warn('[HeroModel] missing material', mk);
        continue;
      }
      const merged = mergeGeometries(geos, false);
      for (const gg of geos) gg.dispose();
      if (!merged) continue;
      const mesh = new HeroSkinnedMesh(merged, mat);
      mesh.name = 'heroSkin_' + mk;
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      g.add(mesh);
      mesh.updateMatrixWorld(true);
      mesh.bind(this.skeleton, mesh.matrixWorld);
      this.meshes[mk] = mesh;
      this.disposables.push(merged);
    }
    this.pieces = [];
    this.rest = {};
    for (const b of this.boneList) this.rest[b.name] = b.position.clone();
    this.hipsRest = this.parts.hips.position.clone();
    this.L1 = this.parts.shinL.position.length();
    this.L2 = this.parts.footL.position.length();
  }

  // ------------------------------------------------------------------ poses
  /**
   * Register an action pose. ch: sparse channel values. opts: { antic: sparse pose, anticT (s), k (in stiffness),
   * z (in damping ratio, <1 overshoots = follow-through), kOut, zOut, noIK }
   */
  definePose(name, ch, o = {}) {
    this.poseLib.set(name, {
      ch: compilePose(ch),
      antic: o.antic ? compilePose({ ...ch, ...o.antic }) : null,
      anticT: o.anticT ?? 0.07,
      k: o.k ?? 26,
      z: o.z ?? 0.62,
      kOut: o.kOut ?? 13,
      zOut: o.zOut ?? 0.95,
      noIK: !!o.noIK,
    });
  }
  /** Request a pose this frame (in addition to model.pose). */
  request(name) {
    if (name) this._req.add(name);
  }

  _initAnim() {
    this._P = new Float32Array(NCH);
    this._A = new Float32Array(NCH);
    this._F = new Float32Array(NCH);
    this._N = new Float32Array(NCH);
    this.spS = 0;
    this._spPrev = 0;
    this.accS = 0;
    this._yawPrev = 0;
    this.yawS = 0;
    this.wFly = 0;
    this.wAir = 0;
    this.leanX = 0;
    this.bankZ = 0;
    this.crouch = 0;
    this.crouchV = 0;
    this._wasGrounded = true;
    this._prevVy = 0;
    this.exert = 0;
    this.breathPh = 0;
    this.fidget = null;
    this.idleT = 0;
    this.nextFidget = 4 + Math.random() * 3;
    this.gy = [null, null];
    this.ikDrop = 0;
    this.groundW = 1;
    this.noIK = 0;
    this.definePose('punch', { 'armR.x': -1.6, 'armR.z': 0.08, 'foreR.x': -0.05, 'armL.x': -0.35, 'foreL.x': -1.5, 'torso.y': -0.35, 'hips.y': -0.1 }, { antic: { 'armR.x': 0.35, 'foreR.x': -1.7, 'torso.y': 0.3 }, anticT: 0.06, k: 34 });
    this.definePose('smash', { 'armL.x': -2.8, 'armR.x': -2.8, 'foreL.x': -0.4, 'foreR.x': -0.4, 'torso.x': -0.1 }, { k: 24, z: 0.7 });
    this.definePose('charge', { 'armL.x': -1.4, 'armR.x': -1.4, 'armL.z': -0.3, 'armR.z': 0.3, 'foreL.x': -0.3, 'foreR.x': -0.3 }, { z: 0.8 });
  }

  /** Neutral standing pose (written into N). */
  _neutral(N) {
    const st = this.style;
    N.fill(0);
    N[CH['armL.z']] = -st.armOut;
    N[CH['armR.z']] = st.armOut;
    N[CH['armL.x']] = 0.04;
    N[CH['armR.x']] = 0.04;
    N[CH['foreL.x']] = -0.2;
    N[CH['foreR.x']] = -0.2;
    N[CH['handL.z']] = 0.12;
    N[CH['handR.z']] = -0.12;
    N[CH['legL.z']] = -st.stance;
    N[CH['legR.z']] = st.stance;
    N[CH['legL.y']] = -0.08;
    N[CH['legR.y']] = 0.08;
    N[CH['torso.x']] = st.hunch;
    N[CH['neck.x']] = -st.hunch * 0.7;
    N[CH['shinL.x']] = 0.04;
    N[CH['shinR.x']] = 0.04;
  }

  _cycle(P, ph, w, A) {
    if (w < 1e-3) return;
    const st = this.style;
    const s = Math.sin(ph),
      c = Math.cos(ph);
    const lg = A.leg * st.stride,
      kn = A.knee * st.stride;
    P[CH['legL.x']] += w * -s * lg;
    P[CH['legR.x']] += w * s * lg;
    const swL = Math.max(0, Math.cos(ph + 0.35)),
      swR = Math.max(0, -Math.cos(ph + 0.35));
    P[CH['shinL.x']] += w * (kn * Math.pow(swL, 1.4) + A.kneeStance * Math.max(0, -c));
    P[CH['shinR.x']] += w * (kn * Math.pow(swR, 1.4) + A.kneeStance * Math.max(0, c));
    const ar = A.arm * st.armSwing;
    P[CH['armL.x']] += w * s * ar;
    P[CH['armR.x']] += w * -s * ar;
    P[CH['armL.z']] += w * -0.04 * A.arm;
    P[CH['armR.z']] += w * 0.04 * A.arm;
    P[CH['foreL.x']] += w * (A.fore + Math.max(0, -s) * A.foreSwing);
    P[CH['foreR.x']] += w * (A.fore + Math.max(0, s) * A.foreSwing);
    P[CH.hipsPY] += w * (A.bobBase + A.bob * Math.cos(2 * ph)) * st.bounce;
    P[CH.hipsPX] += w * A.sway * c;
    P[CH['hips.y']] += w * A.twist * s;
    P[CH['torso.y']] += w * -A.twist * 1.9 * s;
    P[CH['neck.y']] += w * A.twist * 0.9 * s;
    P[CH['torso.z']] += w * st.roll * A.roll * c * (1 + st.heavy * 3);
    P[CH['hips.z']] += w * -0.03 * A.roll * c;
    const ln = A.lean * st.lean;
    P[CH['torso.x']] += w * ln;
    P[CH['hips.x']] += w * A.hipLean * st.lean;
    P[CH['neck.x']] += w * -(ln + A.hipLean * st.lean) * 0.75;
    const toe = (d) => 0.6 * Math.exp(-(d * d) / 0.12) - 0.3 * Math.max(0, Math.cos(d + Math.PI / 2 - 0.35));
    P[CH['footL.x']] += w * A.toe * toe(wrapA(ph + Math.PI / 2 + 0.35));
    P[CH['footR.x']] += w * A.toe * toe(wrapA(ph - Math.PI / 2 + 0.35));
  }

  /** Air pose (jump rise / fall). */
  _airPose(A, s) {
    A.set(this._N);
    const vy = s.verticalSpeed ?? 0;
    const k = smooth(2, -6, vy);
    const t = this.time;
    const set = (c, rise, fall) => (A[CH[c]] += rise + (fall - rise) * k);
    set('legL.x', -0.8, -0.35);
    set('shinL.x', 1.25, 0.45);
    set('legR.x', 0.3, 0.12);
    set('shinR.x', 0.6, 0.3);
    set('armL.x', -0.5, -0.35);
    set('armR.x', 0.4, -0.25);
    set('armL.z', -0.45, -0.95);
    set('armR.z', 0.35, 0.95);
    set('foreL.x', -0.6, -0.35);
    set('foreR.x', -0.5, -0.35);
    set('torso.x', 0.1, -0.05);
    set('footL.x', 0.25, 0.35);
    set('footR.x', 0.45, 0.35);
    set('hipsPY', 0.02, 0);
    // flail for long falls
    const f = smooth(-8, -20, vy);
    A[CH['armL.z']] += Math.sin(t * 9) * 0.25 * f;
    A[CH['armR.z']] += Math.sin(t * 9 + 1.3) * 0.25 * f;
    A[CH['legL.x']] += Math.sin(t * 7) * 0.2 * f;
    A[CH['legR.x']] -= Math.sin(t * 7) * 0.2 * f;
  }

  /** Flight pose (subclasses may override). */
  flyPose(F, s) {
    F.set(this._N);
    const gs = this.group.scale.y || 1;
    const fs = Math.max(s.flySpeed ?? 0, 0.01) / gs;
    const fast = smooth(1.5, 22, fs);
    const vy = (s.verticalSpeed ?? 0) / gs;
    const climb = Math.asin(clamp(vy / fs, -1, 1)) * smooth(2, 8, fs);
    const pitch = fast * clamp(1.45 - climb * 0.9, -0.2, 2.3);
    const hover = 1 - fast;
    const t = this.time;
    F[CH['hips.x']] = pitch;
    F[CH['neck.x']] = -pitch * 0.72 + hover * 0.05;
    F[CH['armR.x']] = hover * 0.1 + fast * -2.95;
    F[CH['armR.z']] = hover * 0.35 + fast * 0.08;
    F[CH['foreR.x']] = hover * -0.35 + fast * -0.02;
    F[CH['armL.x']] = hover * 0.1 + fast * 0.3;
    F[CH['armL.z']] = hover * -0.35 + fast * -0.2;
    F[CH['foreL.x']] = hover * -0.35 + fast * -0.15;
    F[CH['legL.x']] = hover * -0.18 + fast * 0.04 + Math.sin(t * 1.7) * 0.05 * hover;
    F[CH['legR.x']] = hover * 0.06 + fast * -0.04 - Math.sin(t * 1.7) * 0.05 * hover;
    F[CH['shinL.x']] = hover * 0.4 + fast * 0.12;
    F[CH['shinR.x']] = hover * 0.18 + fast * 0.3;
    F[CH['footL.x']] = 0.45 + fast * 0.25;
    F[CH['footR.x']] = 0.5 + fast * 0.25;
    F[CH.hipsPY] = Math.sin(t * 2.1) * 0.03 * hover;
    F[CH['torso.x']] = hover * 0.04;
  }

  /** Subclass hook: modify final channels P before they are written. */
  layer(_dt, _s, _P) {}

  // ------------------------------------------------------------------ animate
  animate(dt, s) {
    if (!this._finished) this.finish();
    dt = Math.min(Math.max(dt, 0), 0.05);
    this.time += dt;
    const st = this.style;
    const p = this.parts;
    const P = this._P,
      N = this._N;
    const gs = this.group.scale.y || 1;
    const vy = s.verticalSpeed ?? 0;
    const flying = !!s.flying || this.pose === 'fly';
    const grounded = !!s.grounded && !flying;
    const sp = (s.speed ?? 0) / gs;
    const spE = sp * st.speedScale;
    if (dt > 0) {
      this.spS += (spE - this.spS) * damp(10, dt);
      const acc = (this.spS - this._spPrev) / dt;
      this._spPrev = this.spS;
      this.accS += (acc - this.accS) * damp(5, dt);
      const ry = this.group.rotation.y;
      const yr = wrapA(ry - this._yawPrev) / dt;
      this._yawPrev = ry;
      this.yawS += (clamp(yr, -12, 12) - this.yawS) * damp(8, dt);
    }
    this.wFly += ((flying ? 1 : 0) - this.wFly) * damp(flying ? 6 : 5, dt);
    this.wAir += ((!grounded && !flying ? 1 : 0) - this.wAir) * damp(grounded ? 16 : 8, dt);

    // landing recovery impulse
    if (grounded && !this._wasGrounded && this._prevVy < -3) {
      const impact = clamp((-this._prevVy / gs - 3) / 22, 0.15, 1);
      this.crouchV += impact * (7 + st.heavy * 4);
    }
    this._wasGrounded = grounded;
    this._prevVy = vy;
    {
      const k = 150,
        c = 15;
      const steps = dt > 1 / 50 ? 2 : 1,
        h = dt / steps;
      for (let i = 0; i < steps; i++) {
        this.crouchV += (-k * this.crouch - c * this.crouchV) * h;
        this.crouch += this.crouchV * h;
      }
    }

    // ---- ground locomotion (blended by speed, phase-synced cycles) ----
    this._neutral(N);
    P.set(N);
    const v = this.spS;
    const wIdle = 1 - smooth(0.05, 1.0, v);
    const wWalk = smooth(0.05, 1.0, v) * (1 - smooth(2.5, 5, v));
    const wRun = smooth(2.5, 5, v) * (1 - smooth(8, 13, v));
    const wSpr = smooth(8, 13, v);
    const freq = (0.85 + 0.85 * (1 - Math.exp(-v / 5))) * st.cadence;
    if (v > 0.05) this.phase += TAU * freq * dt;
    this._cycle(P, this.phase, wWalk, WALK);
    this._cycle(P, this.phase, wRun, RUN);
    this._cycle(P, this.phase, wSpr, SPRINT);

    // breathing (faster/deeper after exertion) + idle micro-sway
    this.exert += (Math.min(v / 10, 1) - this.exert) * damp(v / 10 > this.exert ? 0.6 : 0.15, dt);
    this.breathPh += TAU * (0.24 + this.exert * 0.4) * dt;
    const br = Math.sin(this.breathPh) * (0.6 + this.exert * 1.1) * st.breath;
    this.breath = br;
    P[CH['torso.x']] -= 0.012 * br;
    P[CH['neck.x']] += 0.01 * br;
    P[CH['armL.z']] -= 0.015 * br;
    P[CH['armR.z']] += 0.015 * br;
    P[CH.hipsPY] += 0.003 * br;
    const t = this.time;
    P[CH['torso.z']] += wIdle * Math.sin(t * 0.43) * 0.012;
    P[CH['hips.z']] -= wIdle * Math.sin(t * 0.43) * 0.008;
    P[CH['head.y']] += wIdle * (Math.sin(t * 0.31) * 0.05 + Math.sin(t * 0.77) * 0.02);
    P[CH['head.x']] += wIdle * Math.sin(t * 0.53) * 0.02;

    // idle fidgets
    const anyAct = this.pose || this._req.size;
    if (wIdle > 0.9 && grounded && !anyAct) this.idleT += dt;
    else {
      this.idleT = 0;
      if (this.fidget && (anyAct || !grounded)) this.fidget.t = Math.max(this.fidget.t, this.fidget.dur * 0.85);
    }
    if (!this.fidget && this.idleT > this.nextFidget && st.fidgets.length) {
      const name = st.fidgets[Math.floor(Math.random() * st.fidgets.length)];
      const f = FIDGETS[name];
      this.fidget = { f, c: compilePose(f.pose), t: 0, dur: f.dur, sign: f.mirror && Math.random() < 0.5 ? -1 : 1 };
      this.idleT = 0;
      this.nextFidget = 5 + Math.random() * 5;
    }
    if (this.fidget) {
      const fd = this.fidget;
      fd.t += dt;
      const e = Math.pow(Math.sin(Math.PI * clamp(fd.t / fd.dur, 0, 1)), 2) * wIdle;
      const { idx, val } = fd.c;
      for (let i = 0; i < idx.length; i++) {
        const name = ABONES[Math.floor(idx[i] / 3)];
        const axis = idx[i] % 3;
        const mirrorSign = fd.sign < 0 && (axis !== 0 || idx[i] >= CH.hipsPY) ? -1 : 1;
        let ci = idx[i];
        if (fd.sign < 0 && name && /L$|R$/.test(name)) {
          const other = name.slice(0, -1) + (name.endsWith('L') ? 'R' : 'L');
          ci = CH[other + '.' + 'xyz'[axis]];
        }
        P[ci] += val[i] * e * mirrorSign;
      }
      if (fd.t >= fd.dur) this.fidget = null;
    }

    // ---- air & flight ----
    if (this.wAir > 1e-3) {
      this._airPose(this._A, s);
      const A = this._A,
        w = this.wAir;
      for (let i = 0; i < NCH; i++) P[i] += (A[i] - P[i]) * w;
    }
    if (this.wFly > 1e-3) {
      this.flyPose(this._F, s);
      const F = this._F,
        w = this.wFly;
      for (let i = 0; i < NCH; i++) P[i] += (F[i] - P[i]) * w;
    }

    // ---- landing recovery crouch ----
    const cr = this.crouch;
    if (Math.abs(cr) > 1e-4) {
      P[CH.hipsPY] -= 0.26 * cr;
      P[CH['hips.x']] += 0.22 * cr;
      P[CH['torso.x']] += 0.3 * cr;
      P[CH['neck.x']] -= 0.3 * cr;
      P[CH['armL.z']] -= 0.45 * cr;
      P[CH['armR.z']] += 0.45 * cr;
      P[CH['armL.x']] -= 0.25 * cr;
      P[CH['armR.x']] -= 0.25 * cr;
      P[CH['foreL.x']] -= 0.4 * cr;
      P[CH['foreR.x']] -= 0.4 * cr;
    }

    // ---- action layer (eased with anticipation + follow-through) ----
    if (this.pose && this.pose !== 'fly') this._req.add(this.pose);
    this.noIK = 0;
    for (const [name, def] of this.poseLib) {
      const on = this._req.has(name);
      let a = this.act.get(name);
      if (!a) {
        if (!on) continue;
        a = { w: 0, v: 0, age: 0, on: false, order: 0 };
        this.act.set(name, a);
      }
      if (on && !a.on) {
        a.age = a.w > 0.5 ? Math.max(a.age, def.anticT) : 0;
        a.order = this.time;
      }
      a.on = on;
      a.age += dt;
      const k = on ? def.k : def.kOut,
        z = on ? def.z : def.zOut;
      const steps = Math.max(1, Math.ceil(dt * k / 0.35)),
        h = dt / steps;
      for (let i = 0; i < steps; i++) {
        a.v += (k * k * ((on ? 1 : 0) - a.w) - 2 * z * k * a.v) * h;
        a.w += a.v * h;
      }
      if (!on && a.w < 0.002 && Math.abs(a.v) < 0.01) this.act.delete(name);
    }
    if (this.act.size) {
      const list = [...this.act.entries()].sort((x, y) => x[1].order - y[1].order);
      for (const [name, a] of list) {
        const def = this.poseLib.get(name);
        const w = clamp(a.w, 0, 1.18);
        if (w < 1e-4) continue;
        const { idx, val } = def.ch;
        const an = def.antic && a.age < def.anticT + 0.06 ? def.antic : null;
        const m = an ? smooth(def.anticT, def.anticT + 0.06, a.age) : 1;
        for (let i = 0; i < idx.length; i++) {
          const tv = an ? an.val[i] + (val[i] - an.val[i]) * m : val[i];
          P[idx[i]] += (tv - P[idx[i]]) * w;
        }
        if (def.noIK) this.noIK = Math.max(this.noIK, Math.min(w, 1));
      }
    }
    this.layer(dt, s, P);
    this._req.clear();

    // ---- write bones ----
    const bl = ABONES;
    for (let i = 0; i < bl.length; i++) {
      const b = p[bl[i]];
      if (b) b.rotation.set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
    }
    p.hips.position.set(this.hipsRest.x + P[CH.hipsPX], this.hipsRest.y + P[CH.hipsPY], this.hipsRest.z + P[CH.hipsPZ]);
    const bs = 1 + 0.012 * br;
    p.chest.scale.set(1 + 0.01 * br, bs, 1 + 0.025 * br);

    // ---- root: lean into acceleration, bank into turns, squash & stretch ----
    const gw = (1 - this.wAir) * (1 - this.wFly);
    const leanT = clamp(this.accS * 0.014 * st.lean, -0.14, 0.2) * gw * smooth(0.2, 2, v + Math.abs(this.accS) * 0.2);
    const lat = this.yawS * (s.speed ?? 0) / gs;
    const bankT = -clamp(Math.atan(lat / 9.81) * 0.55, -0.45, 0.45) * st.bank * (gw * smooth(1, 5, v) + this.wFly * 1.6);
    this.leanX += (leanT - this.leanX) * damp(6, dt);
    this.bankZ += (bankT - this.bankZ) * damp(7, dt);
    this.root.rotation.set(this.leanX, 0, this.bankZ);
    const sq = clamp(this.squashAmount || 0, -0.6, 0.6);
    const sy = 1 - sq,
      sxz = 1 / Math.sqrt(Math.max(sy, 0.2));
    this.root.scale.set(sxz, sy, sxz);

    // ---- foot IK / placement ----
    this.groundW = gw;
    this._footIK(dt, gw, P);

    // ---- secondary motion ----
    for (const j of this.springs) j.update(dt);
    this.pose = null;
  }

  _footIK(dt, gw, P) {
    const p = this.parts;
    const footLevel = gw;
    const legIK = gw * (1 - this.noIK) * (this.ikEnabled ? 1 : 0);
    if (footLevel < 0.01) {
      this.gy[0] = this.gy[1] = null;
      this.ikDrop = 0;
      return;
    }
    const g = this.group;
    g.updateMatrixWorld(true);
    const sc = (g.scale.y || 1) * this.root.scale.y;
    const baseY = g.position.y;
    const ah = this.body.ankleH * sc;
    const game = globalThis.__game;
    const rays = legIK > 0.01 && this.quality !== 'low' && game?.physics && game.hero?.model === this;
    const feet = [p.footL, p.footR];
    const slopes = [0, 0];
    const planted = [false, false];
    for (let i = 0; i < 2; i++) {
      feet[i].getWorldPosition(_v);
      let gy = baseY;
      if (rays) {
        _o.set(_v.x, baseY + 0.6 * sc, _v.z);
        const hit = game.physics.raycast(_o, _down, 1.3 * sc, G.STATIC);
        if (hit && Math.abs(hit.point.y - baseY) < 0.45 * sc) {
          gy = hit.point.y;
          // slope pitch along the model's forward axis
          _v2.copy(hit.normal);
          g.getWorldQuaternion(_q).invert();
          _v2.applyQuaternion(_q);
          slopes[i] = clamp(Math.atan2(_v2.z, _v2.y), -0.5, 0.5);
        }
      }
      this.gy[i] = this.gy[i] === null ? gy : this.gy[i] + (gy - this.gy[i]) * damp(20, dt);
      planted[i] = _v.y - baseY < ah + 0.06 * sc;
    }
    // pelvis drop so the lower planted foot can reach
    let drop = 0;
    for (let i = 0; i < 2; i++) if (planted[i]) drop = Math.min(drop, this.gy[i] - baseY);
    this.ikDrop += (drop - this.ikDrop) * damp(14, dt);
    if (legIK > 0.01 && this.ikDrop < -1e-4) {
      p.hips.position.y += (this.ikDrop / sc) * legIK;
      p.hips.updateMatrixWorld(true);
    }
    const legs = [
      [p.legL, p.shinL, p.footL, CH['footL.x']],
      [p.legR, p.shinR, p.footR, CH['footR.x']],
    ];
    const L1 = this.L1,
      L2 = this.L2;
    for (let i = 0; i < 2; i++) {
      const [leg, shin, foot, fch] = legs[i];
      if (legIK > 0.01) {
        foot.getWorldPosition(_v);
        const minY = this.gy[i] + ah;
        const ty = planted[i] ? minY : Math.max(_v.y, minY);
        if (Math.abs(ty - _v.y) > 1e-4) {
          _v.y = ty;
          const hipsObj = leg.parent;
          hipsObj.worldToLocal(_v);
          const Dx = _v.x - leg.position.x,
            Dy = _v.y - leg.position.y,
            Dz = _v.z - leg.position.z;
          const d = clamp(Math.hypot(Dx, Dy, Dz), Math.abs(L1 - L2) + 1e-3, (L1 + L2) * 0.9995);
          const cosK = clamp((L1 * L1 + L2 * L2 - d * d) / (2 * L1 * L2), -1, 1);
          const th = Math.PI - Math.acos(cosK);
          const phi = Math.atan2(-Dz, -Dy);
          const beta = Math.atan2(L2 * Math.sin(th), L1 + L2 * Math.cos(th));
          const lx = phi - beta;
          if (Number.isFinite(lx) && Number.isFinite(th)) {
            leg.rotation.x += (lx - leg.rotation.x) * legIK;
            shin.rotation.x += (th - shin.rotation.x) * legIK;
          }
        }
      }
      // keep the sole level with the ground while planted; toe offsets from the gait remain
      const chain = this.root.rotation.x + p.hips.rotation.x + leg.rotation.x + shin.rotation.x;
      const level = -chain + slopes[i] * (planted[i] ? 1 : 0.5);
      foot.rotation.x = P[fch] + level * footLevel;
    }
  }

  /** World-space eye point (between the eyes, slightly in front). */
  eyeWorld(out = new THREE.Vector3()) {
    const h = this.parts.head;
    h.updateWorldMatrix(true, false);
    return out.copy(this.eyePos ?? _v.set(0, 0.02, 0.11)).applyMatrix4(h.matrixWorld);
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
    this.disposables.length = 0;
    this.group.traverse((o) => {
      if (o.isSkinnedMesh) o.skeleton?.dispose?.();
    });
  }
}

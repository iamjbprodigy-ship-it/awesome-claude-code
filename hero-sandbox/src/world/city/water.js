import * as THREE from 'three';
import { C } from './layout.js';

/**
 * Opaque animated water.
 *  - low:         flat surface, procedural wave normals, fresnel sky reflection, sun / moon glint, fog.
 *  - medium/high: + rolling Gerstner vertex waves on a graded grid (see buildWaterGeometry), foam on wave
 *                 crests and along every shoreline (analytic shore distance: river banks, bay shore, piers,
 *                 bridge pylons, fountain rim) and colour that deepens away from the shore.
 *
 * NATURE holds uniforms shared with the vegetation sway shaders (scenery.js). They are advanced from the
 * water material's update(time), which City calls every frame via setTimeOfDay().
 */
export const NATURE = {
  uWind: { value: new THREE.Vector3(1.5, 0, 0.8) }, // smoothed game.weather.wind (m/s)
  uWindTime: { value: 0 },
};
const _windTarget = new THREE.Vector3(1.5, 0, 0.8);

const MAX_RECTS = 8;
const f = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));

const shoreChunk = /* glsl */ `
uniform vec4 uRects[${MAX_RECTS}];
uniform vec3 uFountain;
// distance (m) from a rest-position water point to the nearest bank / pier / pylon / fountain rim
float shoreDist(vec2 p, float restY) {
  if (restY > -0.5) return max(uFountain.z - length(p - uFountain.xy), 0.0);
  float d;
  if (p.y < SHORE_Z) {
    d = min(p.x - RIVER_X0, RIVER_X1 - p.x);
  } else {
    float ds = (p.x > RIVER_X0 && p.x < RIVER_X1)
      ? min(length(p - vec2(RIVER_X0, SHORE_Z)), length(p - vec2(RIVER_X1, SHORE_Z)))
      : p.y - SHORE_Z;
    d = min(ds, FAR_SHORE_Z - p.y);
  }
  for (int i = 0; i < ${MAX_RECTS}; i++) {
    vec2 q = abs(p - uRects[i].xy) - uRects[i].zw;
    d = min(d, length(max(q, 0.0)) + min(max(q.x, q.y), 0.0));
  }
  return max(d, 0.0);
}
`;

const vert = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
uniform float uTime;
uniform float uWaveAmp;
varying vec3 vWorld;
varying vec3 vRest;
varying vec3 vWaveN;
varying float vCrest;
#ifdef WAVES
${shoreChunk}
// w: x wavelength (m), y amplitude (m), z steepness (sum < 1), w phase
void gerstner(vec4 w, vec2 d, vec2 p, float amp, float horiz, inout vec3 disp, inout vec3 nrm) {
  float k = 6.2831853 / w.x;
  float c = sqrt(9.81 / k);
  float ph = k * (dot(d, p) - c * uTime) + w.w;
  float cf = cos(ph);
  float sf = sin(ph);
  float a = w.y * amp;
  disp.xz += d * (w.z * amp * horiz / k * cf);
  disp.y += a * sf;
  nrm.xz -= d * (k * a * cf);
  nrm.y -= w.z * amp * sf;
}
#endif
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vRest = wp.xyz;
  vec3 nrm = vec3(0.0, 1.0, 0.0);
  vCrest = 0.0;
#ifdef WAVES
  if (wp.y < -0.5) { // open water only (the park fountain stays still)
    vec2 p = wp.xz;
    float sd = shoreDist(p, wp.y);
    float riverK = mix(0.45, 1.0, smoothstep(SHORE_Z - 40.0, SHORE_Z + 60.0, p.y));
    float camFade = 1.0 - smoothstep(320.0, 900.0, distance(cameraPosition.xz, p));
    float amp = uWaveAmp * riverK * camFade * (0.55 + 0.45 * smoothstep(0.0, 8.0, sd));
    float horiz = smoothstep(0.5, 6.0, sd); // keep edges glued to the embankment walls
    vec3 disp = vec3(0.0);
    gerstner(vec4(42.0, 0.34, 0.20, 0.0), vec2(0.8, 0.6), p, amp, horiz, disp, nrm);
    gerstner(vec4(27.0, 0.21, 0.18, 1.7), vec2(0.28, 0.96), p, amp, horiz, disp, nrm);
    gerstner(vec4(17.0, 0.13, 0.17, 4.1), vec2(-0.62, 0.78), p, amp, horiz, disp, nrm);
  #ifdef WAVE4
    gerstner(vec4(12.0, 0.075, 0.15, 2.3), vec2(0.95, -0.31), p, amp, horiz, disp, nrm);
  #endif
    wp.xyz += disp;
    vCrest = disp.y / max(0.6 * amp, 0.05);
  }
#endif
  vWaveN = nrm;
  vWorld = wp.xyz;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const frag = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uDeep;
uniform vec3 uShallow;
uniform vec3 uSky;
uniform vec3 uHorizon;
uniform vec3 uGlow;
uniform float uSunset;
uniform float uNight;
uniform float uOvercast;
uniform float uFlash;
varying vec3 vWorld;
varying vec3 vRest;
varying vec3 vWaveN;
varying float vCrest;
#ifdef FOAM
${shoreChunk}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 fr = fract(p);
  vec2 u = fr * fr * (3.0 - 2.0 * fr);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
             mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}
#endif

vec2 wave(vec2 p, vec2 d, float fq, float a, float s) {
  float ph = dot(p, d) * fq + uTime * s;
  return d * cos(ph) * a * fq;
}

vec3 skyRefl(vec3 R) {
  float h = clamp(R.y, 0.0, 1.0);
  vec3 c = mix(uHorizon, uSky, pow(h, 0.45));
  float sd = max(dot(R, uSunDir), 0.0);
  c += uGlow * pow(sd, 6.0) * uSunset * (1.0 - smoothstep(0.0, 0.5, h)) * 1.4;
  return c;
}

void main() {
  vec2 p = vWorld.xz;
  vec3 V = cameraPosition - vWorld;
  float dist = length(V);
  V /= dist;
  vec2 g = vec2(0.0);
#ifndef WAVES
  g += wave(p, normalize(vec2(0.8, 0.6)), 0.21, 0.35, 1.3);
  g += wave(p, normalize(vec2(-0.5, 0.85)), 0.33, 0.22, 1.7);
#endif
  g += wave(p, normalize(vec2(0.95, -0.3)), 0.61, 0.12, 2.3);
  g += wave(p, normalize(vec2(-0.2, -0.98)), 1.13, 0.06, 3.1);
  g += wave(p, normalize(vec2(0.6, -0.8)), 2.3, 0.025, 4.2);
  g *= 1.0 / (1.0 + dist * 0.006); // calm down far away (anti-alias)
  vec3 Nw = normalize(vWaveN);
  vec3 N = normalize(vec3(Nw.x - g.x, Nw.y, Nw.z - g.y));
  float fres = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  vec3 R = reflect(-V, N);
  R.y = abs(R.y);
  vec3 refl = skyRefl(R);
  refl = mix(refl, vec3(dot(refl, vec3(0.3333))), uOvercast * 0.6) + vec3(0.55, 0.6, 0.75) * uFlash * 0.6;
  float sunUp = smoothstep(-0.05, 0.1, uSunDir.y);

#ifdef FOAM
  float sd = shoreDist(vRest.xz, vRest.y);
  float deep = 1.0 - exp(-sd / 26.0);
  vec3 base = mix(uShallow, uDeep, deep);
  // light scattering through the thin wave crests
  base += uShallow * 0.45 * clamp(vCrest, 0.0, 1.0) * (1.0 - uNight) * sunUp;
#else
  vec3 base = mix(uDeep, uShallow, 0.35 + 0.25 * N.x);
#endif
  vec3 col = mix(base, refl, clamp(fres * 1.15, 0.0, 1.0));

  float rs = max(dot(R, uSunDir), 0.0);
  float glint = pow(rs, 260.0) * 7.0 + pow(rs, 28.0) * 0.12;
  col += uSunColor * glint * (1.0 - uNight) * sunUp * (1.0 - 0.85 * uOvercast);
  // moon glint
  float rm = max(dot(R, -uSunDir), 0.0);
  col += vec3(0.6, 0.7, 0.9) * (pow(rm, 300.0) * 1.5 + pow(rm, 40.0) * 0.05) * uNight;

#ifdef FOAM
  float t = uTime;
  vec2 fp = vRest.xz;
  float n1 = vnoise(fp * 0.42 + vec2(t * 0.13, t * 0.05));
  float n2 = vnoise(fp * 1.6 - vec2(t * 0.19, -t * 0.08));
  float fn = n1 * 0.6 + n2 * 0.4;
  float crest = smoothstep(0.45, 1.0, vCrest + (fn - 0.5) * 0.7);
  float band = exp(-sd * 0.6);
  float lines = smoothstep(0.6, 1.0, sin(sd * 1.25 - t * 1.6 + fn * 5.0) * 0.5 + 0.5) * exp(-sd * 0.15);
  float foam = crest * 0.7 + (band + lines * 0.75) * smoothstep(0.25, 0.75, fn + band * 0.45);
  foam = clamp(foam, 0.0, 1.0) * (1.0 - smoothstep(180.0, 520.0, dist));
  vec3 foamCol = mix(vec3(0.9, 0.94, 0.96) * (0.7 + 0.3 * sunUp), vec3(0.1, 0.13, 0.19), uNight);
  col = mix(col, foamCol, foam * 0.9);
#endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

export function makeWaterMaterial(sky) {
  const q = sky?.game?.quality ?? 'high';
  const defines = { SHORE_Z: f(C.SHORE_Z), FAR_SHORE_Z: f(C.FAR_SHORE_Z), RIVER_X0: f(C.RIVER_X0), RIVER_X1: f(C.RIVER_X1) };
  if (q !== 'low') {
    defines.WAVES = '';
    defines.FOAM = '';
  }
  if (q === 'high') defines.WAVE4 = '';
  const rects = [];
  for (let i = 0; i < MAX_RECTS; i++) rects.push(new THREE.Vector4(1e5, 1e5, 0, 0));
  const m = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uTime: { value: 0 },
        uWaveAmp: { value: 0.9 },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color(1, 1, 1) },
        uDeep: { value: new THREE.Color(0x163447) },
        uShallow: { value: new THREE.Color(0x2b5a66) },
        uSky: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uGlow: { value: new THREE.Color(0xff8a3c) },
        uSunset: { value: 0 },
        uNight: { value: 0 },
        uOvercast: { value: 0 },
        uFlash: { value: 0 },
        uRects: { value: rects },
        uFountain: { value: new THREE.Vector3(1e5, 1e5, 0) },
      },
    ]),
    defines,
    vertexShader: vert,
    fragmentShader: frag,
    fog: true,
  });
  m.name = 'water';
  const shore = q !== 'low';
  // with shore-aware colour, "deep" is the open-water colour and "shallow" the near-bank tint
  const deepDay = new THREE.Color(shore ? 0x123044 : 0x163447), deepNight = new THREE.Color(0x03070c);
  const shDay = new THREE.Color(shore ? 0x2f6e6c : 0x2b5a66), shNight = new THREE.Color(0x07131a);
  let lastTime = null;

  m.userData.update = (time) => {
    const u = m.uniforms, s = sky.uniforms ?? {};
    u.uTime.value = time;
    if (s.uSunDir) u.uSunDir.value.copy(s.uSunDir.value);
    if (s.uSunColor) u.uSunColor.value.copy(s.uSunColor.value);
    if (s.uZenith) u.uSky.value.copy(s.uZenith.value);
    if (s.uHorizon) u.uHorizon.value.copy(s.uHorizon.value);
    if (s.uGlow) u.uGlow.value.copy(s.uGlow.value);
    if (s.uSunset) u.uSunset.value = s.uSunset.value;
    if (s.uOvercast) u.uOvercast.value = s.uOvercast.value;
    if (s.uFlash) u.uFlash.value = s.uFlash.value;
    const night = s.uNight ? s.uNight.value : 0;
    u.uNight.value = night;
    u.uDeep.value.copy(deepDay).lerp(deepNight, night);
    u.uShallow.value.copy(shDay).lerp(shNight, night);

    // shared wind for water + vegetation (smoothed so gust changes never pop)
    const first = lastTime === null;
    const dt = first ? 0 : THREE.MathUtils.clamp(time - lastTime, 0, 0.1);
    lastTime = time;
    const w = sky?.game?.weather?.wind;
    if (w && Number.isFinite(w.x) && Number.isFinite(w.z)) _windTarget.set(w.x, 0, w.z);
    if (first) NATURE.uWind.value.copy(_windTarget);
    else NATURE.uWind.value.lerp(_windTarget, 1 - Math.exp(-dt * 0.9));
    NATURE.uWindTime.value = time;
    const ws = NATURE.uWind.value.length();
    const ampT = THREE.MathUtils.clamp(0.8 + ws * 0.05, 0.6, 1.3);
    u.uWaveAmp.value += (ampT - u.uWaveAmp.value) * (first ? 1 : 1 - Math.exp(-dt * 0.3));
  };

  /** Called by scenery once the layout is known: piers + bridge pylons + fountain become shorelines. */
  m.userData.setShore = (L) => {
    const r = m.uniforms.uRects.value;
    let i = 0;
    const add = (x0, x1, z0, z1) => {
      if (i < MAX_RECTS) r[i++].set((x0 + x1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (z1 - z0) / 2);
    };
    for (const p of L.piers ?? []) add(p.x0, p.x1, p.z0 - 2, p.z1);
    for (const b of L.bridges ?? []) {
      if (b.style !== 'cable') continue;
      const cx = (b.x0 + b.x1) / 2;
      for (const s of [-1, 1]) {
        const pz = b.z + s * (b.deckWidth / 2 + 1.6);
        add(cx - 1.6, cx + 1.6, pz - 1.3, pz + 1.3);
      }
    }
    if (L.parkPlaza) m.uniforms.uFountain.value.set(L.parkPlaza.x, L.parkPlaza.z, 6);
  };
  return m;
}

// ---------------------------------------------------------------------------- geometry

/** Coordinates from a to b: uniform `step` inside [ca, cb], growing geometrically outside it. */
function graded(a, b, ca, cb, step, growth) {
  ca = Math.max(a, ca);
  cb = Math.min(b, cb);
  const core = [];
  const n = Math.max(1, Math.round((cb - ca) / step));
  for (let i = 0; i <= n; i++) core.push(ca + ((cb - ca) * i) / n);
  const lo = [];
  let x = ca, s = step;
  while (x > a) {
    s *= growth;
    x -= s;
    if (x - a < s * 0.6) x = a;
    lo.push(x);
  }
  const hi = [];
  x = cb;
  s = step;
  while (x < b) {
    s *= growth;
    x += s;
    if (b - x < s * 0.6) x = b;
    hi.push(x);
  }
  return [...lo.reverse(), ...core, ...hi];
}

function pushGrid(pos, idx, xs, zs, y) {
  const base = pos.length / 3;
  for (const z of zs) for (const x of xs) pos.push(x, y, z);
  const nx = xs.length;
  for (let j = 0; j < zs.length - 1; j++)
    for (let i = 0; i < nx - 1; i++) {
      const a = base + j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      idx.push(a, c, b, b, c, d); // upward facing (CCW seen from +y)
    }
}

/**
 * Indexed water surface for medium/high: river + bay as graded grids that share their seam vertices,
 * plus extra non-indexed triangles (e.g. the fountain disc) appended as-is.
 * @param {'medium'|'high'} quality
 * @param {number} far       outer extent of the water (m)
 * @param {number[]} extra   flat xyz triangle list to append
 */
export function buildWaterGeometry(quality, far, extra = []) {
  const step = quality === 'high' ? 4 : 6;
  const growth = quality === 'high' ? 1.12 : 1.16;
  const Y = C.WATER_LEVEL;
  const riverN = Math.max(2, Math.round((C.RIVER_X1 - C.RIVER_X0) / step));
  const riverXs = [];
  for (let i = 0; i <= riverN; i++) riverXs.push(C.RIVER_X0 + ((C.RIVER_X1 - C.RIVER_X0) * i) / riverN);
  const left = graded(-far, C.RIVER_X0, -700, C.RIVER_X0, step, growth);
  const right = graded(C.RIVER_X1, far, C.RIVER_X1, 760, step, growth);
  const bayXs = [...left.slice(0, -1), ...riverXs, ...right.slice(1)];
  const bayZs = graded(C.SHORE_Z, C.FAR_SHORE_Z, C.SHORE_Z, C.SHORE_Z + 150, step, growth);
  const riverZs = graded(-far, C.SHORE_Z, -720, C.SHORE_Z, step, growth);
  const pos = [], idx = [];
  pushGrid(pos, idx, riverXs, riverZs, Y);
  pushGrid(pos, idx, bayXs, bayZs, Y);
  const base = pos.length / 3;
  for (let i = 0; i < extra.length; i++) pos.push(extra[i]);
  for (let i = 0; i < extra.length / 3; i++) idx.push(base + i);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  g.computeBoundingBox();
  g.boundingBox.min.y -= 2;
  g.boundingBox.max.y += 2;
  g.computeBoundingSphere();
  return g;
}

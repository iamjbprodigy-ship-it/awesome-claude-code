import * as THREE from 'three';
import { C } from './layout.js';
import { SKY_GLSL, CLOUD_GLSL, CLOUD_H, fogUniforms } from './atmosphere.js';

/**
 * Water (Environment agent): one camera-following, radially-graded grid (a cheap clipmap) that lies
 * under the whole city at C.WATER_LEVEL; land at y = 0 occludes it, so no clipping is needed and the
 * GPU early-z rejects hidden fragments.
 *   - 4 Gerstner waves in the vertex shader (gentle in the river, swell in the bay), faded with
 *     distance to avoid grid swimming; analytic normals.
 *   - Detail normals with a two-phase FLOW MAP in the river (current runs south).
 *   - Shore-distance texture baked on the CPU from the city layout (isWater + bridge pylons):
 *     drives depth colour (turquoise shallows -> deep blue-green) and animated shoreline/pier foam.
 *   - Fresnel reflection of the analytic physical sky (+ cloud deck), Kelvin sun glint, moon glint.
 *   - waterImpulse(x, z, strength): expanding ring ripples (8 slots) — vertex displacement + normals.
 *   - Rain: procedural raindrop ring ripples on the surface when weather rains.
 */
const MAX_RIP = 8;
const SHORE_RANGE = 48; // metres encoded in the shore texture

function bakeShore(city, q) {
  const res = q === 'low' ? 4 : 2;
  const x0 = -680, x1 = 680, z0 = -680, z1 = 1100;
  const W = Math.ceil((x1 - x0) / res), H = Math.ceil((z1 - z0) / res);
  const d = new Float32Array(W * H);
  const BIG = 1e6;
  const pylons = [];
  for (const b of city.bridges ?? []) {
    if (b.style !== 'cable') continue;
    const cx = (b.x0 + b.x1) / 2;
    for (const s of [-1, 1]) pylons.push([cx - 2.2, cx + 2.2, b.z + s * (b.deckWidth / 2 + 1.6) - 2, b.z + s * (b.deckWidth / 2 + 1.6) + 2]);
  }
  for (let j = 0; j < H; j++) {
    const z = z0 + (j + 0.5) * res;
    for (let i = 0; i < W; i++) {
      const x = x0 + (i + 0.5) * res;
      let water = city._overWater(x, z) && !city._onPier(x, z);
      if (water) for (const p of pylons) if (x > p[0] && x < p[1] && z > p[2] && z < p[3]) { water = false; break; }
      d[j * W + i] = water ? BIG : 0;
    }
  }
  // two-pass chamfer distance (3-4 weights approximated with 1 / 1.414)
  const D = 1.4142;
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++) {
      const k = j * W + i;
      let v = d[k];
      if (v === 0) continue;
      if (i > 0) v = Math.min(v, d[k - 1] + 1);
      if (j > 0) {
        v = Math.min(v, d[k - W] + 1);
        if (i > 0) v = Math.min(v, d[k - W - 1] + D);
        if (i < W - 1) v = Math.min(v, d[k - W + 1] + D);
      }
      d[k] = v;
    }
  for (let j = H - 1; j >= 0; j--)
    for (let i = W - 1; i >= 0; i--) {
      const k = j * W + i;
      let v = d[k];
      if (v === 0) continue;
      if (i < W - 1) v = Math.min(v, d[k + 1] + 1);
      if (j < H - 1) {
        v = Math.min(v, d[k + W] + 1);
        if (i < W - 1) v = Math.min(v, d[k + W + 1] + D);
        if (i > 0) v = Math.min(v, d[k + W - 1] + D);
      }
      d[k] = v;
    }
  const data = new Uint8Array(W * H * 4);
  for (let k = 0; k < W * H; k++) {
    const m = Math.min(d[k] * res, SHORE_RANGE) / SHORE_RANGE;
    data[k * 4] = m * 255;
    data[k * 4 + 3] = 255;
  }
  const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return { tex: t, rect: new THREE.Vector4(x0, z0, 1 / (x1 - x0), 1 / (z1 - z0)) };
}

const vert = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
uniform vec3 uCenter;
uniform float uRadius;
uniform float uTime;
uniform float uLevel;
uniform float uSwell;
uniform vec4 uRip[${MAX_RIP}];
uniform float uRipT;
varying vec3 vWorld;
varying vec3 vGN;
varying float vCrest;

vec2 ripple(vec2 p, vec4 r) {
  // returns (height, d height / d dist)
  float age = uRipT - r.z;
  if (r.w <= 0.0 || age < 0.0 || age > 5.0) return vec2(0.0);
  float d = distance(p, r.xy);
  float front = age * 7.0;
  float x = d - front;
  float env = exp(-x * x / (1.0 + age * 1.5)) * r.w * exp(-age * 0.8) / (1.0 + d * 0.08);
  return vec2(sin(x * 2.2) * env, cos(x * 2.2) * 2.2 * env);
}

void main() {
  vec2 g = position.xz;
  vec2 wxz = sign(g) * pow(abs(g), vec2(2.3)) * uRadius + uCenter.xz;
  float camD = length(wxz - cameraPosition.xz);
  float river = (1.0 - smoothstep(${C.SHORE_Z - 40}.0, ${C.SHORE_Z + 60}.0, wxz.y));
  float amp = mix(0.42, 0.07, river) * uSwell * (1.0 - smoothstep(140.0, 420.0, camD));
  vec3 P = vec3(wxz.x, uLevel, wxz.y);
  vec3 N = vec3(0.0, 1.0, 0.0);
  float crest = 0.0;
  // dir.xy, wavelength, steepness
  vec4 W[4];
  W[0] = vec4(normalize(mix(vec2(0.35, 0.94), vec2(0.0, 1.0), river)), mix(34.0, 9.0, river), 0.55);
  W[1] = vec4(normalize(mix(vec2(-0.55, 0.83), vec2(0.25, 0.97), river)), mix(21.0, 6.0, river), 0.5);
  W[2] = vec4(normalize(vec2(0.82, 0.57)), mix(12.5, 3.7, river), 0.45);
  W[3] = vec4(normalize(vec2(-0.2, 0.98)), mix(7.3, 2.3, river), 0.4);
  float flow = river * 1.2;
  for (int i = 0; i < 4; i++) {
    vec2 D = W[i].xy;
    float k = 6.2831853 / W[i].z;
    float c = sqrt(9.81 / k);
    float A = amp * (1.0 / (1.0 + float(i) * 0.9));
    float Q = W[i].w / (k * A * 4.0 + 1e-4);
    float ph = k * (dot(D, wxz) - (c + flow * D.y) * uTime);
    float s = sin(ph), co = cos(ph);
    P.x += Q * A * D.x * co;
    P.z += Q * A * D.y * co;
    P.y += A * s;
    N.x -= D.x * k * A * co;
    N.z -= D.y * k * A * co;
    N.y -= Q * k * A * s;
    crest += max(s, 0.0) * A;
  }
  for (int i = 0; i < ${MAX_RIP}; i++) {
    vec2 r = ripple(wxz, uRip[i]);
    P.y += r.x;
  }
  vCrest = crest / max(amp, 1e-3);
  vGN = normalize(N);
  vWorld = P;
  vec4 mvPosition = viewMatrix * vec4(P, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const frag = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
${SKY_GLSL}
${CLOUD_GLSL}
uniform float uTime;
uniform vec3 uSunCol;
uniform vec3 uAmb;
uniform vec3 uDeep;
uniform vec3 uShallow;
uniform vec3 uZenithCol;
uniform vec3 uHorizonCol;
uniform sampler2D uShore;
uniform vec4 uShoreRect;
uniform vec4 uRip[${MAX_RIP}];
uniform float uRipT;
uniform float uRain;
uniform vec3 uKeyDir;
varying vec3 vWorld;
varying vec3 vGN;
varying float vCrest;

vec2 wave(vec2 p, vec2 d, float f, float a, float s) {
  float ph = dot(p, d) * f + uTime * s;
  return d * cos(ph) * a * f;
}
vec2 detail(vec2 p) {
  vec2 g = wave(p, vec2(0.8, 0.6), 0.61, 0.10, 2.3);
  g += wave(p, vec2(-0.5, 0.866), 1.13, 0.06, 3.1);
  g += wave(p, vec2(0.6, -0.8), 2.3, 0.03, 4.2);
  g += wave(p, vec2(-0.96, -0.28), 4.1, 0.012, 5.9);
  return g;
}
vec2 rippleG(vec2 p, vec4 r) {
  float age = uRipT - r.z;
  if (r.w <= 0.0 || age < 0.0 || age > 5.0) return vec2(0.0);
  vec2 dv = p - r.xy;
  float d = length(dv);
  float x = d - age * 7.0;
  float env = exp(-x * x / (1.0 + age * 1.5)) * r.w * exp(-age * 0.8) / (1.0 + d * 0.08);
  return dv / max(d, 1e-3) * cos(x * 2.2) * 2.2 * env;
}
float hash2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 rainG(vec2 p) {
  vec2 cell = floor(p * 1.4);
  vec2 f = fract(p * 1.4) - 0.5;
  float h = hash2(cell);
  float t = fract(uTime * 1.1 + h);
  vec2 o = vec2(hash2(cell + 3.1), hash2(cell + 7.7)) - 0.5;
  vec2 dv = f - o * 0.5;
  float d = length(dv);
  float ring = sin((d - t * 0.55) * 40.0) * exp(-abs(d - t * 0.55) * 18.0) * (1.0 - t);
  return dv / max(d, 1e-3) * ring;
}

void main() {
  vec2 p = vWorld.xz;
  vec3 V = cameraPosition - vWorld;
  float dist = length(V);
  V /= dist;
  vec2 suv = (p - uShoreRect.xy) * uShoreRect.zw;
  float shore = texture2D(uShore, suv).r * ${SHORE_RANGE.toFixed(1)};
  if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) shore = ${SHORE_RANGE.toFixed(1)};

  // flow map (river current to the south), two phases to hide the reset
  float inRiver = step(p.y, ${C.SHORE_Z}.0) * step(${C.RIVER_X0}.0, p.x) * step(p.x, ${C.RIVER_X1}.0);
  float rx = (p.x - ${(C.RIVER_X0 + C.RIVER_X1) / 2}.0) / ${(C.RIVER_X1 - C.RIVER_X0) / 2}.0;
  vec2 flow = vec2(0.0, 1.6) * inRiver * max(1.0 - rx * rx, 0.15);
#ifdef WATER_LOW
  vec2 g = detail(p - flow * uTime * 0.6);
#else
  float ph0 = fract(uTime * 0.12), ph1 = fract(uTime * 0.12 + 0.5);
  vec2 g = mix(detail(p - flow * ph0 * 8.0), detail(p - flow * ph1 * 8.0 + 17.0), abs(ph0 - 0.5) * 2.0);
#endif
  for (int i = 0; i < ${MAX_RIP}; i++) g += rippleG(p, uRip[i]) * 0.9;
  if (uRain > 0.01) g += rainG(p) * 0.35 * uRain * (1.0 - smoothstep(20.0, 60.0, dist));
  g *= 1.0 / (1.0 + dist * 0.008);
  vec3 N = normalize(vGN + vec3(-g.x, 0.0, -g.y));

  float fres = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  vec3 R = reflect(-V, N);
  R.y = abs(R.y);
#ifdef WATER_LOW
  vec3 refl = mix(uHorizonCol, uZenithCol, smoothstep(0.0, 0.6, R.y));
#else
  vec3 refl = skyRadiance(normalize(vec3(R.x, max(R.y, 0.004), R.z)));
  float tc = (${CLOUD_H.toFixed(1)} - vWorld.y) / max(R.y, 0.05);
  refl = mix(refl, uAmb * 0.55 + uSunCol * 0.1, cloudDensity(vWorld.xz + R.xz * tc) * smoothstep(0.0, 0.15, R.y) * 0.9);
#endif

  // depth colour from distance to the shore (bed is ~3.8 m deep; shallows ramp near walls)
  float deep = smoothstep(1.0, 26.0, shore);
  vec3 body = mix(uShallow, uDeep, deep);
  float ndl = max(dot(N, uKeyDir), 0.0);
  vec3 lit = body * (uSunCol * (0.25 + 0.35 * ndl) + uAmb * 0.9);
  // subsurface-ish glow through wave crests facing the sun
  lit += uShallow * uSunCol * pow(max(dot(-V, uKeyDir), 0.0), 4.0) * clamp(vCrest, 0.0, 1.0) * 0.25;
  vec3 col = mix(lit, refl, clamp(fres * 1.1, 0.0, 1.0));

  // glints (sun: Kelvin key colour; moon at night)
  float spec = pow(max(dot(R, uSunDir), 0.0), 700.0) * 90.0 + pow(max(dot(R, uSunDir), 0.0), 70.0) * 0.6;
  col += uSunCol * spec * step(0.0, uSunDir.y) * (1.0 - uOvercast);
  col += vec3(0.6, 0.7, 0.9) * pow(max(dot(R, uMoonDir), 0.0), 400.0) * 3.0 * uNight;

  // foam: shoreline / piers / pylons + wave crests in the bay
  float n1 = texture2D(uCloudTex, p * 0.045 + flow * uTime * 0.01).g;
  float n2 = texture2D(uCloudTex, p * 0.13 - vec2(uTime * 0.012, uTime * 0.008)).b;
  float band = 0.5 + 0.5 * sin(shore * 2.4 - uTime * 1.7 + n1 * 6.0);
  float foam = (1.0 - smoothstep(0.4, 3.2 + band * 1.5, shore + n1 * 2.2)) * smoothstep(0.35, 0.65, n2 + band * 0.3);
  foam = max(foam, smoothstep(0.82, 1.05, vCrest + n2 * 0.35) * 0.7 * (1.0 - smoothstep(150.0, 350.0, dist)));
  foam *= 1.0 - smoothstep(250.0, 700.0, dist);
  col = mix(col, vec3(0.9, 0.93, 0.95) * (uSunCol * (0.5 + 0.5 * ndl) * 0.35 + uAmb * 0.9), clamp(foam, 0.0, 1.0) * 0.85);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

function gradedGrid(n) {
  const g = new THREE.PlaneGeometry(2, 2, n, n).rotateX(-Math.PI / 2);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5);
  return g;
}

export class Water {
  constructor(city, sky) {
    const game = city.game, q = game.quality;
    this.game = game;
    this.sky = sky;
    const shore = bakeShore(city, q);
    this.shoreTex = shore.tex;
    this.rip = Array.from({ length: MAX_RIP }, () => new THREE.Vector4(0, 0, -100, 0));
    this.ripCursor = 0;
    this.time = 0;
    const S = sky.uniforms;
    const uniforms = {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      ...fogUniforms(),
      // shared sky uniforms (same objects -> always in sync)
      uSunDir: S.uSunDir, uMoonDir: S.uMoonDir, uSunE: S.uSunE, uMoonE: S.uMoonE, uNight: S.uNight, uHaze: S.uHaze,
      uOvercast: S.uOvercast, uOvercastCol: S.uOvercastCol, uNightCol: S.uNightCol, uTwilight: S.uTwilight, uLightning: S.uLightning,
      uCloudTex: S.uCloudTex, uCloudOff: S.uCloudOff, uCloudCover: S.uCloudCover, uCloudSun: S.uCloudSun, uCloudShadow: S.uCloudShadow,
      uTime: { value: 0 }, uLevel: { value: C.WATER_LEVEL }, uCenter: { value: new THREE.Vector3() }, uRadius: { value: 2600 },
      uSwell: { value: 1 }, uRip: { value: this.rip }, uRipT: { value: 0 }, uRain: { value: 0 },
      uSunCol: { value: new THREE.Color() }, uAmb: { value: new THREE.Color() }, uKeyDir: { value: new THREE.Vector3(0, 1, 0) },
      uDeep: { value: new THREE.Color(0x0b3a3e) }, uShallow: { value: new THREE.Color(0x2f8c86) },
      uZenithCol: { value: new THREE.Color() }, uHorizonCol: { value: new THREE.Color() },
      uShore: { value: shore.tex }, uShoreRect: { value: shore.rect },
    };
    this.material = new THREE.ShaderMaterial({
      uniforms, vertexShader: vert, fragmentShader: frag, fog: true, defines: q === 'low' ? { WATER_LOW: '' } : {},
    });
    this.grid = q === 'high' ? 200 : q === 'medium' ? 150 : 90;
    this.mesh = new THREE.Mesh(gradedGrid(this.grid), this.material);
    this.mesh.name = 'water';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1; // after opaque ground: land at y = 0 rejects hidden water early
    this.mesh.matrixAutoUpdate = false;

    // park fountain: tiny flat mirror
    this.fountainMaterial = new THREE.MeshStandardMaterial({ color: 0x1d4a55, roughness: 0.06, metalness: 0.0, envMapIntensity: 1.4 });
  }

  /** Expanding ring ripple. strength ~0.3 (footstep) .. 1 (hero splash) .. 3 (huge impact). */
  impulse(x, z, strength = 1) {
    const r = this.rip[this.ripCursor];
    this.ripCursor = (this.ripCursor + 1) % MAX_RIP;
    r.set(x, z, this.time, Math.min(strength, 4) * 0.35);
  }

  update(dt, camera, wetRain) {
    this.time += dt;
    const u = this.material.uniforms, S = this.sky.uniforms, sky = this.sky;
    u.uTime.value = this.time;
    u.uRipT.value = this.time;
    u.uRain.value = wetRain;
    u.uSwell.value = 1 + sky.wx.overcast * 0.6 + wetRain * 0.4;
    // snap the grid centre to the coarsest inner cell to avoid vertex swimming near the camera
    const step = (2 / this.grid) ** 2.3 * u.uRadius.value * 4;
    u.uCenter.value.set(Math.round(camera.position.x / step) * step, 0, Math.round(camera.position.z / step) * step);
    u.uSunCol.value.copy(sky.sun.color).multiplyScalar(sky.sun.intensity);
    u.uKeyDir.value.copy(sky.lightDir);
    u.uAmb.value.copy(sky.hemi.color).multiplyScalar(sky.hemi.intensity * 0.35);
    u.uZenithCol.value.copy(S.uCloudAmb.value).multiplyScalar(0.8);
    u.uHorizonCol.value.copy(S.uFogCol.value);
  }
}

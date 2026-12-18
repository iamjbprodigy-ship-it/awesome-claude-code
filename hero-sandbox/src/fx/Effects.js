import * as THREE from 'three';

/**
 * Shared visual effects. Everything is pooled; four instanced draw calls cover all particles/decals.
 *
 * Public API (v1 signatures kept; extra opts are optional):
 *   fx.burst(pos, {count, color, speed, life, size, gravity, spread, dir, additive?, streak?, chips?, route?})
 *        Bright colours -> additive velocity-stretched streaks. Dull colours -> lit specks + some 3D debris chips.
 *        Rising greys become smoke puffs, rising fire colours become flipbook flames (route:false disables).
 *   fx.dust(pos, radius, count, {color}?)              soft dust cloud puffs
 *   fx.shockwave(pos, radius, color, life)             expanding ring (+ ground glow flash when near the ground)
 *   fx.flash(pos, color, intensity, distance, life)    transient point light
 *   fx.beam(color, width) -> {set(from,to,w), visible, mesh, dispose()}   persistent soft-edged beam
 *   fx.tracer(from, to, color, width, life)            one-shot beam (pooled)
 *   fx.shake(amount, duration)                         camera shake (CameraRig reads shakeAmt/shakeTime)
 *   fx.update(dt)
 * New:
 *   fx.smoke(pos, {count,size,growth,life,color,alpha,rise,spread,velocity,duration}) -> handle when duration set
 *   fx.fire(pos, {size,duration,rate,smoke,color,follow,light}) -> handle {stop(), setPosition(v), alive, position}
 *        duration omitted = 3 s; duration: Infinity = continuous until stop(). follow = Vector3 or Object3D.
 *   fx.sparks(pos, {count,color,speed,life,size,gravity,dir,spread})  hot, cooling, bouncing streaks
 *   fx.debris(pos, {count,color,speed,size,life,dir,spread})         lit 3D chips
 *   fx.explosion(pos, {radius, scale, scorch, linger})                fireball + smoke + sparks + chips + scorch
 *   fx.scorch(pos, radius) / fx.groundFlash(pos, radius, color, life) ground decals
 *   fx.dustColumn(basePos, width, height, color)                      building-collapse cloud
 * Auto hooks on game.events: 'damage' (kind fire | explosive | electric | energy), 'building:collapsed',
 * 'building:damaged' (debris chips).
 *
 * Soft particles: effects can't read scene depth cheaply here (no depth pre-pass), so puffs fade per-fragment
 * where the billboard meets the ground plane and fade out as the camera gets inside them (distance/size fade).
 */

const QSCALE = { low: 0.45, medium: 0.7, high: 1 };
const CAPS = {
  low: { streak: 1200, puff: 320, chip: 80, decal: 32, emit: 8, auto: 4, tracer: 8, cell: 64 },
  medium: { streak: 2000, puff: 600, chip: 180, decal: 48, emit: 16, auto: 8, tracer: 12, cell: 128 },
  high: { streak: 3000, puff: 900, chip: 300, decal: 64, emit: 24, auto: 12, tracer: 16, cell: 128 },
};
const FLAME_FPS = 14;
const DECAL_RING = 0,
  DECAL_GLOW = 1,
  DECAL_SCORCH = 2;

const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _camP = new THREE.Vector3();
const _camF = new THREE.Vector3(0, 0, -1);
const ZERO = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const NULL_HANDLE = Object.freeze({
  stop() {},
  setPosition() {
    return this;
  },
  alive: false,
  position: ZERO,
});

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const sstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const rnd = (a, b) => a + Math.random() * (b - a);

// --------------------------------------------------------------------------------------------- GLSL

// expects `vec3 c` (linear colour) and `float a` (coverage); vAdd 1 = additive, 0 = alpha (premultiplied blend)
const FX_OUT = /* glsl */ `
    gl_FragColor = vec4( c, 1.0 );
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #ifdef USE_FOG
      #ifdef FOG_EXP2
        float fogF = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
      #else
        float fogF = smoothstep( fogNear, fogFar, vFogDepth );
      #endif
      gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogF * ( 1.0 - vAdd ) ) * ( 1.0 - fogF * vAdd );
    #endif
    gl_FragColor = vec4( gl_FragColor.rgb * a, a * ( 1.0 - vAdd ) );
`;

const STREAK_VS = /* glsl */ `
  attribute vec4 iPos;
  attribute vec4 iVel;
  attribute vec4 iCol;
  attribute float iAdd;
  uniform vec3 uCamR;
  uniform vec3 uCamU;
  varying vec2 vUv;
  varying vec4 vCol;
  varying float vAdd;
  #include <fog_pars_vertex>
  void main() {
    vec2 sv = vec2( dot( iVel.xyz, uCamR ), dot( iVel.xyz, uCamU ) );
    float sl = length( sv );
    vec2 ax = sl > 0.0001 ? sv / sl : vec2( 1.0, 0.0 );
    float len = min( sl * iVel.w, 6.0 );
    float hw = iPos.w * 0.375;
    float hl = hw + len * 0.5;
    vec2 lp = vec2( position.x * hl - len * 0.5, position.y * hw );
    vec2 off = ax * lp.x + vec2( -ax.y, ax.x ) * lp.y;
    vec3 wp = iPos.xyz + uCamR * off.x + uCamU * off.y;
    vec4 mvPosition = viewMatrix * vec4( wp, 1.0 );
    gl_Position = projectionMatrix * mvPosition;
    vUv = position.xy;
    vCol = iCol;
    vAdd = iAdd;
    #include <fog_vertex>
  }
`;

const STREAK_FS = /* glsl */ `
  uniform vec3 uAmb;
  varying vec2 vUv;
  varying vec4 vCol;
  varying float vAdd;
  #include <fog_pars_fragment>
  void main() {
    float d = length( vUv );
    float a = ( 1.0 - smoothstep( 0.15, 1.0, d ) ) * vCol.a;
    float core = max( 1.0 - d * 1.6, 0.0 );
    vec3 c = vCol.rgb * mix( uAmb, vec3( 1.0 ), vAdd ) * ( 1.0 + vAdd * core * core * 1.5 );
    ${FX_OUT}
  }
`;

const PUFF_VS = /* glsl */ `
  attribute vec4 iA;
  attribute vec4 iB;
  attribute vec4 iC;
  uniform vec3 uCamR;
  uniform vec3 uCamU;
  varying vec2 vUv;
  varying vec4 vCol;
  varying float vAdd;
  varying vec3 vSoft;
  #include <fog_pars_vertex>
  void main() {
    float s = iA.w * 0.5;
    float cr = cos( iC.x );
    float sr = sin( iC.x );
    vec2 p = vec2( position.x * cr - position.y * sr, position.x * sr + position.y * cr ) * s;
    vec3 wp = iA.xyz + uCamR * p.x + uCamU * p.y;
    vec4 mvPosition = viewMatrix * vec4( wp, 1.0 );
    gl_Position = projectionMatrix * mvPosition;
    float cell = iC.y + 0.5;
    vec2 cxy = vec2( floor( mod( cell, 4.0 ) ), floor( cell / 4.0 ) );
    vUv = ( cxy + position.xy * 0.5 + 0.5 ) * 0.25;
    vCol = iB;
    vAdd = iC.z;
    float cd = length( iA.xyz - cameraPosition );
    float nearFade = clamp( ( cd - s * 0.35 ) / max( s * 0.9, 0.5 ), 0.0, 1.0 );
    vSoft = vec3( wp.y - iC.w, max( s * 0.35, 0.05 ), nearFade );
    #include <fog_vertex>
  }
`;

const PUFF_FS = /* glsl */ `
  uniform sampler2D uMap;
  uniform vec3 uAmb;
  varying vec2 vUv;
  varying vec4 vCol;
  varying float vAdd;
  varying vec3 vSoft;
  #include <fog_pars_fragment>
  void main() {
    vec4 t = texture2D( uMap, vUv );
    float soft = clamp( vSoft.x / vSoft.y, 0.0, 1.0 ) * vSoft.z;
    vec3 smokeC = vCol.rgb * uAmb * ( 0.42 + 0.78 * t.r );
    vec3 fireC = vCol.rgb * t.rgb * 2.4;
    vec3 c = mix( smokeC, fireC, vAdd );
    float a = t.a * vCol.a * soft;
    ${FX_OUT}
  }
`;

const DECAL_VS = /* glsl */ `
  attribute vec4 iA;
  attribute vec4 iB;
  attribute vec4 iC;
  varying vec2 vUv;
  varying vec4 vCol;
  varying float vAdd;
  #include <fog_pars_vertex>
  void main() {
    float cr = cos( iC.x );
    float sr = sin( iC.x );
    vec2 p = vec2( position.x * cr - position.y * sr, position.x * sr + position.y * cr ) * iA.w;
    vec3 wp = iA.xyz + vec3( p.x, 0.0, p.y );
    vec4 mvPosition = viewMatrix * vec4( wp, 1.0 );
    gl_Position = projectionMatrix * mvPosition;
    float cell = iC.y + 0.5;
    vec2 cxy = vec2( floor( mod( cell, 2.0 ) ), floor( cell / 2.0 ) );
    vUv = ( cxy + position.xy * 0.5 + 0.5 ) * 0.5;
    vCol = iB;
    vAdd = iC.z;
    #include <fog_vertex>
  }
`;

const DECAL_FS = /* glsl */ `
  uniform sampler2D uMap;
  uniform vec3 uAmb;
  varying vec2 vUv;
  varying vec4 vCol;
  varying float vAdd;
  #include <fog_pars_fragment>
  void main() {
    vec4 t = texture2D( uMap, vUv );
    vec3 c = vCol.rgb * t.rgb * mix( uAmb, vec3( 1.0 ), vAdd );
    float a = t.a * vCol.a;
    ${FX_OUT}
  }
`;

// ------------------------------------------------------------------------------- procedural textures
// Generated into byte arrays (DataTexture) rather than via 2D-canvas putImageData, which premultiplies
// alpha and bands the faint smoke edges. Still 100% procedural, no image files.

function makeNoise(seed) {
  let s = seed >>> 0 || 1;
  const r = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const vals = new Float32Array(256);
  const perm = new Uint8Array(512);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    vals[i] = r();
    p[i] = i;
  }
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const n2 = (x, y) => {
    const xi = Math.floor(x),
      yi = Math.floor(y);
    const xf = x - xi,
      yf = y - yi;
    const u = xf * xf * (3 - 2 * xf),
      v = yf * yf * (3 - 2 * yf);
    const X = xi & 255,
      Y = yi & 255;
    const a = vals[perm[perm[X] + Y]],
      b = vals[perm[perm[X + 1] + Y]],
      c = vals[perm[perm[X] + Y + 1]],
      d = vals[perm[perm[X + 1] + Y + 1]];
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  return (x, y, oct = 4) => {
    let sum = 0,
      amp = 0.5,
      f = 1,
      norm = 0;
    for (let o = 0; o < oct; o++) {
      sum += n2(x * f, y * f) * amp;
      norm += amp;
      amp *= 0.5;
      f *= 2.03;
    }
    return sum / norm;
  };
}

function dataTexture(data, size) {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/** 4x4 atlas: cells 0-7 smoke/dust puffs (rgb = self-shadow term, a = density), 8-15 looping flame flipbook. */
function buildPuffAtlas(cell) {
  const S = cell * 4;
  const d = new Uint8Array(S * S * 4);
  const fbm = makeNoise(9173);
  for (let c = 0; c < 8; c++) {
    const ox = (c % 4) * cell,
      oy = Math.floor(c / 4) * cell;
    const sx = c * 17.31,
      sy = c * 9.17 + 3.3;
    for (let y = 0; y < cell; y++) {
      const ny = ((y + 0.5) / cell) * 2 - 1; // +1 = top (row 0 is the bottom of a DataTexture)
      for (let x = 0; x < cell; x++) {
        const nx = ((x + 0.5) / cell) * 2 - 1;
        const f = fbm(nx * 2.1 + sx, ny * 2.1 + sy, 4);
        const f2 = fbm(nx * 4.6 + sy, ny * 4.6 + sx, 3);
        const rr = Math.hypot(nx, ny);
        const r = rr * (0.78 + (1 - f) * 0.6);
        let dens = 1 - sstep(0.22, 1.0, r);
        dens *= 0.5 + 0.65 * f2;
        const a = clamp01(dens * 1.3) * (1 - sstep(0.9, 1.0, rr));
        const shade = clamp01(0.6 + ny * 0.3 + (f2 - 0.5) * 0.75 + (f - 0.5) * 0.3);
        const i = ((oy + y) * S + ox + x) * 4;
        d[i] = d[i + 1] = d[i + 2] = shade * 255;
        d[i + 3] = a * 255;
      }
    }
  }
  const SC = 2.2;
  for (let fr = 0; fr < 8; fr++) {
    const c = 8 + fr;
    const ox = (c % 4) * cell,
      oy = Math.floor(c / 4) * cell;
    const t = fr / 8; // loop: blend two time-offset samples so frame 8 == frame 0
    for (let y = 0; y < cell; y++) {
      const h = (y + 0.5) / cell; // 0 bottom .. 1 top
      const swA = fbm(h * 1.4 - t * SC * 0.7, 7.3, 2),
        swB = fbm(h * 1.4 - (t - 1) * SC * 0.7, 7.3, 2);
      const xo = (swA * (1 - t) + swB * t - 0.5) * 0.55 * h;
      const w = 0.58 * Math.sqrt(sstep(0.0, 0.25, h)) * Math.pow(Math.max(0, 1 - h), 0.8);
      for (let x = 0; x < cell; x++) {
        const nx = ((x + 0.5) / cell) * 2 - 1;
        const nA = fbm(nx * 2.4 + 3.1, h * 2.8 - t * SC, 4),
          nB = fbm(nx * 2.4 + 3.1, h * 2.8 - (t - 1) * SC, 4);
        const n = nA * (1 - t) + nB * t;
        const body = clamp01(1 - Math.abs(nx - xo) / Math.max(w, 1e-3));
        const inten = clamp01((body * (0.55 + 0.8 * n) - h * 0.4 * (1 - n)) * 1.45);
        let r, g, b;
        if (inten < 0.35) {
          const k = inten / 0.35;
          r = 0.9 * k;
          g = 0.14 * k;
          b = 0.02 * k;
        } else if (inten < 0.7) {
          const k = (inten - 0.35) / 0.35;
          r = 0.9 + 0.1 * k;
          g = 0.14 + 0.36 * k;
          b = 0.02 + 0.06 * k;
        } else {
          const k = (inten - 0.7) / 0.3;
          r = 1;
          g = 0.5 + 0.42 * k;
          b = 0.08 + 0.52 * k;
        }
        const a = sstep(0.02, 0.32, inten) * (1 - sstep(0.92, 1.0, Math.abs(nx))) * (1 - sstep(0.95, 1.0, h));
        const i = ((oy + y) * S + ox + x) * 4;
        d[i] = r * 255;
        d[i + 1] = g * 255;
        d[i + 2] = b * 255;
        d[i + 3] = a * 255;
      }
    }
  }
  return dataTexture(d, S);
}

/** 2x2 atlas: 0 shock ring, 1 radial glow, 2 scorch blotch, 3 unused. */
function buildDecalAtlas(cell) {
  const S = cell * 2;
  const d = new Uint8Array(S * S * 4);
  const fbm = makeNoise(4242);
  for (let c = 0; c < 3; c++) {
    const ox = (c % 2) * cell,
      oy = Math.floor(c / 2) * cell;
    for (let y = 0; y < cell; y++) {
      const ny = ((y + 0.5) / cell) * 2 - 1;
      for (let x = 0; x < cell; x++) {
        const nx = ((x + 0.5) / cell) * 2 - 1;
        const r = Math.hypot(nx, ny);
        let rr = 1,
          gg = 1,
          bb = 1,
          a;
        if (c === DECAL_RING) {
          const peak = Math.exp(-(((r - 0.86) / 0.055) ** 2));
          const trail = r < 0.86 ? Math.exp(-(((0.86 - r) / 0.28) ** 2)) * 0.35 : 0;
          a = (peak + trail) * (1 - sstep(0.95, 1.0, r));
        } else if (c === DECAL_GLOW) {
          a = Math.min(1, Math.pow(clamp01(1 - r), 2.2) + Math.pow(clamp01(1 - r * 2.2), 2) * 0.6);
        } else {
          const ang = Math.atan2(ny, nx);
          const s = fbm(Math.cos(ang) * 2.5 + 11, Math.sin(ang) * 2.5 + 5, 3);
          const f = fbm(nx * 3 + 1.7, ny * 3 + 8.2, 4);
          const edge = 0.55 + 0.45 * s;
          let dens = 1 - sstep(edge * 0.4, edge, r * (0.85 + (1 - f) * 0.3));
          dens *= 0.6 + 0.4 * f;
          const e = 1 - dens;
          rr = 0.03 + 0.12 * e;
          gg = 0.025 + 0.08 * e;
          bb = 0.02 + 0.05 * e;
          a = clamp01(dens * 1.1) * 0.92 * (1 - sstep(0.95, 1.0, r));
        }
        const i = ((oy + y) * S + ox + x) * 4;
        d[i] = rr * 255;
        d[i + 1] = gg * 255;
        d[i + 2] = bb * 255;
        d[i + 3] = clamp01(a) * 255;
      }
    }
  }
  return dataTexture(d, S);
}

function quadGeometry() {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.instanceCount = 0;
  return g;
}

function instAttr(geo, name, cap, size) {
  const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * size), size);
  a.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute(name, a);
  return a;
}

/** Upload only the live prefix. Re-uses one range object per attribute (addUpdateRange would allocate). */
function markRange(attr, count) {
  const r = (attr._fxRange ??= { start: 0, count: 0 });
  r.count = count * attr.itemSize;
  attr.clearUpdateRanges();
  attr.updateRanges.push(r);
  attr.needsUpdate = true;
}

/** Premultiplied blend: alpha-blended (smoke, specks, scorch) and additive (fire, sparks, glows) share one draw. */
function fxMaterial(vs, fs, extra) {
  const mat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]),
    vertexShader: vs,
    fragmentShader: fs,
    transparent: true,
    depthWrite: false,
    fog: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  Object.assign(mat.uniforms, extra);
  return mat;
}

/** Soft edge for cylinder beams: fade by |N.V| so the tube reads as a glowing volume, not a hard pipe. */
function softBeamMaterial(color, opacity, rimPow) {
  const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vFxRim;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n{ vec3 fxN = normalize( normalMatrix * normal ); vec3 fxV = normalize( -mvPosition.xyz ); vFxRim = abs( dot( fxN, fxV ) ); }');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vFxRim;')
      .replace('#include <opaque_fragment>', `diffuseColor.a *= pow( vFxRim, ${rimPow.toFixed(2)} );\n#include <opaque_fragment>`);
  };
  mat.customProgramCacheKey = () => 'fx-soft-beam-' + rimPow;
  return mat;
}

// ============================================================================================ Effects

export class Effects {
  constructor(game) {
    this.game = game;
    const scene = game.scene;
    const ql = CAPS[game.quality] ? game.quality : 'high';
    this.qualityLevel = ql;
    this.caps = CAPS[ql];
    this.Q = QSCALE[ql];

    // shared uniforms (same objects referenced by every fx material)
    this.uCamR = { value: new THREE.Vector3(1, 0, 0) };
    this.uCamU = { value: new THREE.Vector3(0, 1, 0) };
    this.uAmb = { value: new THREE.Vector3(1, 1, 1) };

    this._initStreaks(scene);
    this._initPuffs(scene);
    this._initChips(scene);
    this._initDecals(scene);

    // light pool (mobile: keep tiny)
    this.lights = [];
    const nL = ql === 'low' ? 2 : 4;
    for (let i = 0; i < nL; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 30, 2);
      l.visible = false;
      scene.add(l);
      this.lights.push({ light: l, t: 1, life: 1, intensity: 0 });
    }

    // beams / tracers share one tube geometry
    this.beamGeo = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
    this.beamGeo.translate(0, 0.5, 0);
    this.beamGeo.rotateX(Math.PI / 2);
    this.tracers = [];
    this.tracerFree = [];

    // fire / smoke emitters (fixed pool)
    this.emitters = [];
    for (let i = 0; i < this.caps.emit; i++) {
      this.emitters.push({
        active: false, gen: 0, pos: new THREE.Vector3(), follow: null, type: 0, t: 0, duration: 0, stopping: false, fade: 0,
        size: 1, rate: 0, smokeRate: 0, accF: 0, accS: 0, color: new THREE.Color(), smokeColor: new THREE.Color(), auto: false, light: true, gy: 0,
      });
    }
    this._lightT = 0;
    this._thr = { spark: -1, chip: -1, fire: -1 };
    this.time = 0;
    this._steals = 0;

    this.shakeAmt = 0;
    this.shakeTime = 0;

    // reusable puff spawn spec (no per-spawn allocation)
    this._ps = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, s0: 1, s1: 2, life: 1, r: 1, g: 1, b: 1, a: 1, fire: 0, drag: 1, rise: 1, wind: 1, fadeIn: 0, gy: 0, rot: 0, rs: 0 };

    const ev = game.events;
    if (ev?.on) {
      ev.on('damage', (e) => this._onDamage(e));
      ev.on('building:collapsed', (e) => this._onCollapse(e));
      ev.on('building:damaged', (e) => this._onBuildingDamaged(e));
    }
  }

  // ------------------------------------------------------------------------------------- init

  _initStreaks(scene) {
    const cap = this.caps.streak;
    this.sCap = cap;
    this.sPos = new Float32Array(cap * 3);
    this.sVel = new Float32Array(cap * 3);
    this.sCol = new Float32Array(cap * 3);
    this.sLife = new Float32Array(cap);
    this.sMax = new Float32Array(cap);
    this.sGrav = new Float32Array(cap);
    this.sSize = new Float32Array(cap);
    this.sAlpha = new Float32Array(cap);
    this.sAdd = new Uint8Array(cap);
    this.sHeat = new Uint8Array(cap);
    this.sStreak = new Float32Array(cap);
    this.sGy = new Float32Array(cap);
    this.sBounce = new Float32Array(cap);
    this.sDrag = new Float32Array(cap);
    this.sCursor = 0;
    const geo = quadGeometry();
    this.sgPos = instAttr(geo, 'iPos', cap, 4);
    this.sgVel = instAttr(geo, 'iVel', cap, 4);
    this.sgCol = instAttr(geo, 'iCol', cap, 4);
    this.sgAdd = instAttr(geo, 'iAdd', cap, 1);
    const mat = fxMaterial(STREAK_VS, STREAK_FS, { uCamR: this.uCamR, uCamU: this.uCamU, uAmb: this.uAmb });
    this.streakMesh = new THREE.Mesh(geo, mat);
    this.streakMesh.frustumCulled = false;
    this.streakMesh.renderOrder = 12;
    this.streakMesh.visible = false;
    scene.add(this.streakMesh);
  }

  _initPuffs(scene) {
    const cap = this.caps.puff;
    this.pCap = cap;
    this.pPos = new Float32Array(cap * 3);
    this.pVel = new Float32Array(cap * 3);
    this.pCol = new Float32Array(cap * 3);
    this.pAge = new Float32Array(cap);
    this.pLife = new Float32Array(cap);
    this.pS0 = new Float32Array(cap);
    this.pS1 = new Float32Array(cap);
    this.pRot = new Float32Array(cap);
    this.pRs = new Float32Array(cap);
    this.pA = new Float32Array(cap);
    this.pFire = new Uint8Array(cap);
    this.pCell = new Float32Array(cap);
    this.pDrag = new Float32Array(cap);
    this.pRise = new Float32Array(cap);
    this.pWind = new Float32Array(cap);
    this.pFadeIn = new Float32Array(cap);
    this.pGy = new Float32Array(cap);
    this.pAlive = new Uint8Array(cap);
    this.pFree = new Int32Array(cap);
    this.pFreeN = cap;
    for (let i = 0; i < cap; i++) this.pFree[i] = cap - 1 - i;
    this.pOrder = new Int32Array(cap);
    this.pOrderN = 0;
    this.pKey = new Float32Array(cap);

    const geo = quadGeometry();
    this.pgA = instAttr(geo, 'iA', cap, 4);
    this.pgB = instAttr(geo, 'iB', cap, 4);
    this.pgC = instAttr(geo, 'iC', cap, 4);
    this.puffTex = buildPuffAtlas(this.caps.cell);
    const mat = fxMaterial(PUFF_VS, PUFF_FS, { uCamR: this.uCamR, uCamU: this.uCamU, uAmb: this.uAmb, uMap: { value: this.puffTex } });
    this.puffMesh = new THREE.Mesh(geo, mat);
    this.puffMesh.frustumCulled = false;
    this.puffMesh.renderOrder = 11;
    this.puffMesh.visible = false;
    scene.add(this.puffMesh);
  }

  _initChips(scene) {
    const cap = this.caps.chip;
    this.cCap = cap;
    this.cPos = new Float32Array(cap * 3);
    this.cVel = new Float32Array(cap * 3);
    this.cRot = new Float32Array(cap * 3);
    this.cAv = new Float32Array(cap * 3);
    this.cCol = new Float32Array(cap * 3);
    this.cLife = new Float32Array(cap);
    this.cMax = new Float32Array(cap);
    this.cSize = new Float32Array(cap);
    this.cGy = new Float32Array(cap);
    this.cCursor = 0;
    const geo = new THREE.IcosahedronGeometry(1, 0);
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
    this.chipMesh = new THREE.InstancedMesh(geo, mat, cap);
    this.chipMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.chipMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.chipMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.chipMesh.count = 0;
    this.chipMesh.frustumCulled = false;
    this.chipMesh.visible = false;
    scene.add(this.chipMesh);
  }

  _initDecals(scene) {
    const cap = this.caps.decal;
    this.dCap = cap;
    this.dPos = new Float32Array(cap * 3);
    this.dR = new Float32Array(cap);
    this.dT = new Float32Array(cap);
    this.dLife = new Float32Array(cap).fill(1);
    this.dType = new Uint8Array(cap);
    this.dCol = new Float32Array(cap * 3);
    this.dA = new Float32Array(cap);
    this.dRot = new Float32Array(cap);
    this.dAlive = new Uint8Array(cap);
    const geo = quadGeometry();
    this.dgA = instAttr(geo, 'iA', cap, 4);
    this.dgB = instAttr(geo, 'iB', cap, 4);
    this.dgC = instAttr(geo, 'iC', cap, 4);
    this.decalTex = buildDecalAtlas(this.caps.cell);
    const mat = fxMaterial(DECAL_VS, DECAL_FS, { uAmb: this.uAmb, uMap: { value: this.decalTex } });
    mat.side = THREE.DoubleSide;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -2;
    mat.polygonOffsetUnits = -4;
    this.decalMesh = new THREE.Mesh(geo, mat);
    this.decalMesh.frustumCulled = false;
    this.decalMesh.renderOrder = 10;
    this.decalMesh.visible = false;
    scene.add(this.decalMesh);
  }

  // ------------------------------------------------------------------------------------ helpers

  _groundY(x, z) {
    const w = this.game.world;
    if (!w?.groundHeightAt) return 0;
    if (w.isWater?.(x, z)) return -1.2; // water surface
    return w.groundHeightAt(x, z);
  }

  /** Spawn one puff from this._ps. Returns slot or -1. */
  _spawnPuff() {
    let i;
    if (this.pFreeN > 0) {
      i = this.pFree[--this.pFreeN];
      this.pOrder[this.pOrderN++] = i;
    } else {
      // pool full: recycle the most-faded live puff (bounded work per frame); it keeps its place in pOrder
      if (this._steals++ > 6) return -1;
      let bk = -1;
      i = -1;
      for (let n = 0; n < this.pOrderN; n++) {
        const j = this.pOrder[n];
        const k = this.pAge[j] / this.pLife[j];
        if (k > bk) {
          bk = k;
          i = j;
        }
      }
      if (i < 0) return -1;
    }
    const P = this._ps;
    const i3 = i * 3;
    this.pPos[i3] = P.x;
    this.pPos[i3 + 1] = P.y;
    this.pPos[i3 + 2] = P.z;
    this.pVel[i3] = P.vx;
    this.pVel[i3 + 1] = P.vy;
    this.pVel[i3 + 2] = P.vz;
    this.pCol[i3] = P.r;
    this.pCol[i3 + 1] = P.g;
    this.pCol[i3 + 2] = P.b;
    this.pAge[i] = 0;
    this.pLife[i] = Math.max(P.life, 0.05);
    this.pS0[i] = P.s0;
    this.pS1[i] = P.s1;
    this.pRot[i] = P.rot;
    this.pRs[i] = P.rs;
    this.pA[i] = P.a;
    this.pFire[i] = P.fire;
    this.pCell[i] = Math.floor(Math.random() * 8); // smoke variant, or flipbook phase for fire
    this.pDrag[i] = P.drag;
    this.pRise[i] = P.rise;
    this.pWind[i] = P.wind;
    this.pFadeIn[i] = P.fadeIn;
    this.pGy[i] = P.gy;
    this.pAlive[i] = 1;
    return i;
  }

  _streak(x, y, z, vx, vy, vz, r, g, b, life, size, grav, add, heat, streak, gy, bounce, drag, alpha) {
    const i = this.sCursor;
    this.sCursor = (i + 1) % this.sCap;
    const i3 = i * 3;
    this.sPos[i3] = x;
    this.sPos[i3 + 1] = y;
    this.sPos[i3 + 2] = z;
    this.sVel[i3] = vx;
    this.sVel[i3 + 1] = vy;
    this.sVel[i3 + 2] = vz;
    this.sCol[i3] = r;
    this.sCol[i3 + 1] = g;
    this.sCol[i3 + 2] = b;
    this.sLife[i] = this.sMax[i] = life;
    this.sSize[i] = size;
    this.sGrav[i] = grav;
    this.sAdd[i] = add;
    this.sHeat[i] = heat;
    this.sStreak[i] = streak;
    this.sGy[i] = gy;
    this.sBounce[i] = bounce;
    this.sDrag[i] = drag;
    this.sAlpha[i] = alpha;
  }

  _chip(x, y, z, vx, vy, vz, r, g, b, size, life, gy) {
    const i = this.cCursor;
    this.cCursor = (i + 1) % this.cCap;
    const i3 = i * 3;
    this.cPos[i3] = x;
    this.cPos[i3 + 1] = y;
    this.cPos[i3 + 2] = z;
    this.cVel[i3] = vx;
    this.cVel[i3 + 1] = vy;
    this.cVel[i3 + 2] = vz;
    this.cRot[i3] = Math.random() * 6.28;
    this.cRot[i3 + 1] = Math.random() * 6.28;
    this.cRot[i3 + 2] = Math.random() * 6.28;
    this.cAv[i3] = rnd(-12, 12);
    this.cAv[i3 + 1] = rnd(-12, 12);
    this.cAv[i3 + 2] = rnd(-12, 12);
    this.cCol[i3] = r;
    this.cCol[i3 + 1] = g;
    this.cCol[i3 + 2] = b;
    this.cLife[i] = this.cMax[i] = life;
    this.cSize[i] = size;
    this.cGy[i] = gy;
  }

  _decal(type, x, y, z, radius, life, color, alpha) {
    let i = -1;
    for (let n = 0; n < this.dCap; n++) {
      if (!this.dAlive[n]) {
        i = n;
        break;
      }
    }
    if (i < 0) {
      let bk = -1; // full: recycle the most-finished one
      for (let n = 0; n < this.dCap; n++) {
        const k = this.dT[n] / this.dLife[n];
        if (k > bk) {
          bk = k;
          i = n;
        }
      }
    }
    const i3 = i * 3;
    this.dAlive[i] = 1;
    this.dType[i] = type;
    this.dPos[i3] = x;
    this.dPos[i3 + 1] = y;
    this.dPos[i3 + 2] = z;
    this.dR[i] = radius;
    this.dT[i] = 0;
    this.dLife[i] = Math.max(life, 0.05);
    _c.set(color);
    this.dCol[i3] = _c.r;
    this.dCol[i3 + 1] = _c.g;
    this.dCol[i3 + 2] = _c.b;
    this.dA[i] = alpha;
    this.dRot[i] = Math.random() * 6.283;
  }

  // ------------------------------------------------------------------------------- public: core

  burst(p, o = {}) {
    const count = o.count ?? 30;
    if (!(count > 0)) return;
    const speed = o.speed ?? 8;
    const life = o.life ?? 0.8;
    const size = o.size ?? 0.5;
    const gravity = o.gravity ?? 9.81;
    const col = o.color ?? 0xffaa33;
    const hex = typeof col === 'number' ? col : _c.set(col).getHex();
    const r8 = (hex >> 16) & 255,
      g8 = (hex >> 8) & 255,
      b8 = hex & 255;
    const mx = Math.max(r8, g8, b8),
      mn = Math.min(r8, g8, b8);
    const sat = mx ? (mx - mn) / mx : 0;
    const lum = (0.2126 * r8 + 0.7152 * g8 + 0.0722 * b8) / 255;
    const add = o.additive === true ? 1 : o.additive === false ? 0 : sat < 0.3 && lum < 0.85 ? 0 : 1;

    if (o.route !== false && gravity < 0) {
      if (r8 > 200 && b8 < 110 && r8 > g8 && g8 < 225) return this._routeFlames(p, o, count, speed, life, size, gravity, hex);
      if (sat < 0.3) return this._routeSmoke(p, o, count, speed, life, size, gravity, hex, lum);
    }

    _c.set(hex);
    const cr = _c.r,
      cg = _c.g,
      cb = _c.b;
    const gy = this._groundY(p.x, p.z);
    const sp = o.spread ?? 0.4;
    const dir = o.dir;
    let specks = count;
    // dull, falling, fast bursts are debris: throw some real lit chips too
    if (!add && o.chips !== false && gravity > 0 && speed >= 5 && size >= 0.3) {
      const nChips = Math.min(Math.round(count * 0.3 * this.Q), 40);
      if (nChips > 0) {
        this._chipsFrom(p, nChips, speed, size * 0.32, dir, sp, cr * 0.8, cg * 0.8, cb * 0.8, gy, life * 2.5 + 1);
        specks = Math.max(1, count - nChips);
      }
    }
    const streak = o.streak ?? (add ? 0.045 : 0.02);
    for (let n = 0; n < specks; n++) {
      let vx = Math.random() * 2 - 1,
        vy = Math.random() * 2 - 1,
        vz = Math.random() * 2 - 1;
      const l = Math.hypot(vx, vy, vz) || 1;
      const s = speed * (0.3 + Math.random() * 0.7);
      vx = (vx / l) * s;
      vy = (vy / l) * s;
      vz = (vz / l) * s;
      if (dir) {
        vx = dir.x * speed + vx * sp;
        vy = dir.y * speed + vy * sp;
        vz = dir.z * speed + vz * sp;
      }
      this._streak(p.x, p.y, p.z, vx, vy, vz, cr, cg, cb, life * (0.6 + Math.random() * 0.4), size * (0.5 + Math.random()), gravity, add, 0, streak, gy, add ? 0.3 : 0.2, add ? 0 : 0.3, add ? 1 : 0.9);
    }
  }

  _routeFlames(p, o, count, speed, life, size, gravity, hex) {
    _c.set(hex);
    const P = this._ps;
    const dir = o.dir ?? UP;
    const sp = o.spread ?? 0.5;
    const gy = this._groundY(p.x, p.z);
    const n = Math.max(1, Math.ceil(count * 0.5));
    for (let k = 0; k < n; k++) {
      P.x = p.x + rnd(-0.3, 0.3) * size;
      P.y = p.y;
      P.z = p.z + rnd(-0.3, 0.3) * size;
      P.vx = dir.x * speed * 0.6 + rnd(-1, 1) * sp * speed * 0.5;
      P.vy = dir.y * speed * 0.6 + rnd(0, 1) * sp * speed * 0.3;
      P.vz = dir.z * speed * 0.6 + rnd(-1, 1) * sp * speed * 0.5;
      P.s0 = size * rnd(1.5, 2.1);
      P.s1 = P.s0 * 0.45;
      P.life = life * rnd(0.9, 1.25);
      P.r = Math.min(1, _c.r * 1.1 + 0.1);
      P.g = _c.g * 0.9 + 0.12;
      P.b = _c.b * 0.6 + 0.05;
      P.a = 1;
      P.fire = 1;
      P.drag = 2.2;
      P.rise = 1.5 - gravity * 0.4;
      P.wind = 0.35;
      P.fadeIn = 0;
      P.gy = gy;
      P.rot = rnd(-0.2, 0.2);
      P.rs = 0;
      this._spawnPuff();
    }
    if (Math.random() < 0.3) {
      this.smoke(_v.set(p.x, p.y + size * 1.4, p.z), { count: 1, size: size * 1.4, growth: 3.5, life: 2.6, color: 0x2e2a27, alpha: 0.5, rise: 1.8 });
    }
  }

  _routeSmoke(p, o, count, speed, life, size, gravity, hex, lum) {
    const dir = o.dir;
    this.smoke(p, {
      count: Math.max(1, Math.ceil(count * 0.6 * (0.5 + 0.5 * this.Q))),
      size: size * 1.6,
      growth: 2.6,
      life: Math.max(0.8, life * 1.8),
      color: hex,
      alpha: lum > 0.7 ? 0.38 : 0.55,
      rise: Math.min(3, Math.max(0.5, -gravity * 0.6)),
      spread: speed * 0.3,
      velocity: dir ? _v2.copy(dir).multiplyScalar(speed * 0.5) : null,
    });
  }

  dust(p, radius = 4, count = 8, o = null) {
    const n = Math.max(1, Math.round(count * (0.55 + 0.45 * this.Q)));
    _c.set(o?.color ?? 0x8a8378);
    const P = this._ps;
    const sp = 0.5 + radius / 8;
    for (let k = 0; k < n; k++) {
      P.x = p.x + (Math.random() - 0.5) * radius;
      P.y = p.y + Math.random() * radius * 0.3;
      P.z = p.z + (Math.random() - 0.5) * radius;
      P.vx = (Math.random() - 0.5) * 3 * sp;
      P.vy = rnd(0.3, 1.6) * sp;
      P.vz = (Math.random() - 0.5) * 3 * sp;
      P.s0 = radius * rnd(0.45, 0.75);
      P.s1 = P.s0 * rnd(1.8, 2.5);
      P.life = rnd(2, 4) * (0.8 + Math.min(radius, 12) / 20);
      const v = rnd(0.85, 1.1);
      P.r = _c.r * v;
      P.g = _c.g * v;
      P.b = _c.b * v;
      P.a = 0.62;
      P.fire = 0;
      P.drag = 1.1;
      P.rise = 0.35;
      P.wind = 0.7;
      P.fadeIn = 0.06;
      P.gy = this._groundY(P.x, P.z);
      P.rot = Math.random() * 6.283;
      P.rs = rnd(-0.3, 0.3);
      this._spawnPuff();
    }
  }

  shockwave(p, radius = 10, color = 0xffffff, life = 0.5) {
    this._decal(DECAL_RING, p.x, p.y + 0.2, p.z, radius, life, color, 1);
    const gy = this._groundY(p.x, p.z);
    if (radius >= 3 && Math.abs(p.y - gy) < 2.5) this._decal(DECAL_GLOW, p.x, gy + 0.06, p.z, radius * 0.35, Math.min(life, 0.35), color, 1.2);
  }

  flash(p, color = 0xffffff, intensity = 50, distance = 30, life = 0.2) {
    let l = this.lights[0];
    for (let i = 1; i < this.lights.length; i++) {
      const x = this.lights[i];
      if (x.t / x.life > l.t / l.life) l = x;
    }
    l.light.visible = true;
    l.light.color.set(color);
    l.light.position.copy(p);
    l.light.distance = distance;
    l.light.intensity = intensity;
    l.intensity = intensity;
    l.t = 0;
    l.life = life;
  }

  beam(color = 0xff3311, width = 0.15) {
    const geo = this.beamGeo;
    const mat = softBeamMaterial(color, 0.9, 1.6);
    const coreMat = softBeamMaterial(0xffffff, 0.9, 0.8);
    const mesh = new THREE.Mesh(geo, mat);
    const core = new THREE.Mesh(geo, coreMat);
    core.scale.set(0.4, 0.4, 1);
    core.frustumCulled = false;
    mesh.add(core);
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 9;
    core.renderOrder = 9;
    const scene = this.game.scene;
    scene.add(mesh);
    return {
      mesh,
      get visible() {
        return mesh.visible;
      },
      set visible(v) {
        mesh.visible = v;
      },
      set(from, to, w = width) {
        mesh.position.copy(from);
        const len = from.distanceTo(to);
        mesh.lookAt(to);
        mesh.scale.set(w, w, Math.max(len, 0.01));
      },
      dispose() {
        scene.remove(mesh);
        mat.dispose();
        coreMat.dispose();
      },
    };
  }

  tracer(from, to, color = 0x66ccff, width = 0.1, life = 0.12) {
    let b = this.tracerFree.pop();
    if (!b) b = this.tracers.length >= this.caps.tracer ? this.tracers.shift().b : this.beam(color, width);
    b.mesh.material.color.set(color);
    b.set(from, to, width);
    b.visible = true;
    this.tracers.push({ b, t: 0, life, width });
  }

  shake(amount = 0.5, duration = 0.3) {
    this.shakeAmt = Math.max(this.shakeAmt, amount);
    this.shakeTime = Math.max(this.shakeTime, duration);
  }

  // ------------------------------------------------------------------------------- public: new

  /** Smoke puffs. With opts.duration returns a continuous smoke emitter handle. */
  smoke(p, o = {}) {
    if (o.duration != null) return this._emitter(p, o, 1);
    const n = o.count ?? 6;
    const size = o.size ?? 1.5;
    const growth = o.growth ?? 3;
    const life = o.life ?? 3.5;
    _c.set(o.color ?? 0x3a3633);
    const cr = _c.r,
      cg = _c.g,
      cb = _c.b;
    const alpha = o.alpha ?? 0.6;
    const rise = o.rise ?? 1.6;
    const spread = o.spread ?? 0.5;
    const vel = o.velocity;
    const gy = this._groundY(p.x, p.z);
    const P = this._ps;
    for (let k = 0; k < n; k++) {
      P.x = p.x + rnd(-0.3, 0.3) * size;
      P.y = p.y + rnd(0, 0.3) * size;
      P.z = p.z + rnd(-0.3, 0.3) * size;
      P.vx = (vel ? vel.x : 0) + rnd(-1, 1) * spread;
      P.vy = (vel ? vel.y : 0) + rnd(0, 1) * spread;
      P.vz = (vel ? vel.z : 0) + rnd(-1, 1) * spread;
      P.s0 = size * rnd(0.8, 1.2);
      P.s1 = P.s0 * growth * rnd(0.85, 1.15);
      P.life = life * rnd(0.8, 1.2);
      const v = rnd(0.85, 1.12);
      P.r = cr * v;
      P.g = cg * v;
      P.b = cb * v;
      P.a = alpha;
      P.fire = 0;
      P.drag = o.drag ?? 1.2;
      P.rise = rise * rnd(0.8, 1.2);
      P.wind = o.wind ?? 1;
      P.fadeIn = o.fadeIn ?? 0.08;
      P.gy = gy;
      P.rot = Math.random() * 6.283;
      P.rs = rnd(-0.35, 0.35);
      this._spawnPuff();
    }
    return NULL_HANDLE;
  }

  /** Animated flipbook fire with smoke. Timed (opts.duration, default 3 s) or continuous (Infinity). */
  fire(p, o = {}) {
    return this._emitter(p, o, 0);
  }

  sparks(p, o = {}) {
    const count = Math.max(1, Math.round((o.count ?? 16) * (0.5 + 0.5 * this.Q)));
    const speed = o.speed ?? 12;
    const life = o.life ?? 0.55;
    const size = Math.max(o.size ?? 0.14, 0.1);
    const grav = o.gravity ?? 14;
    const sp = o.spread ?? 0.6;
    const dir = o.dir;
    _c.set(o.color ?? 0xffb048);
    const gy = this._groundY(p.x, p.z);
    for (let n = 0; n < count; n++) {
      let vx = Math.random() * 2 - 1,
        vy = Math.random() * 2 - 0.6,
        vz = Math.random() * 2 - 1;
      const l = Math.hypot(vx, vy, vz) || 1;
      const s = speed * rnd(0.35, 1);
      vx = (vx / l) * s;
      vy = (vy / l) * s;
      vz = (vz / l) * s;
      if (dir) {
        vx = dir.x * s + vx * sp;
        vy = dir.y * s + vy * sp;
        vz = dir.z * s + vz * sp;
      }
      this._streak(p.x, p.y, p.z, vx, vy, vz, _c.r, _c.g, _c.b, life * rnd(0.5, 1.1), size * rnd(0.7, 1.3), grav, 1, 1, o.streak ?? 0.055, gy, 0.4, 0.6, 1);
    }
  }

  debris(p, o = {}) {
    const n = Math.max(1, Math.round((o.count ?? 10) * this.Q));
    _c.set(o.color ?? 0x6e6a64);
    this._chipsFrom(p, n, o.speed ?? 9, o.size ?? 0.18, o.dir, o.spread ?? 0.8, _c.r, _c.g, _c.b, this._groundY(p.x, p.z), o.life ?? 3);
  }

  _chipsFrom(p, n, speed, size, dir, sp, r, g, b, gy, life) {
    for (let k = 0; k < n; k++) {
      let vx = Math.random() * 2 - 1,
        vy = Math.random() * 1.6 - 0.3,
        vz = Math.random() * 2 - 1;
      const l = Math.hypot(vx, vy, vz) || 1;
      const s = speed * rnd(0.3, 1);
      vx = (vx / l) * s;
      vy = (vy / l) * s + speed * 0.25;
      vz = (vz / l) * s;
      if (dir) {
        vx = dir.x * s + vx * sp;
        vy = dir.y * s + vy * sp;
        vz = dir.z * s + vz * sp;
      }
      const v = rnd(0.75, 1.1);
      this._chip(p.x, p.y, p.z, vx, vy, vz, r * v, g * v, b * v, size * rnd(0.5, 1.25), life * rnd(0.7, 1.2), gy);
    }
  }

  scorch(p, radius = 3) {
    const gy = this._groundY(p.x, p.z);
    this._decal(DECAL_SCORCH, p.x, gy + 0.035, p.z, radius, rnd(10, 14), 0xffffff, 0.95);
  }

  groundFlash(p, radius = 4, color = 0xffa040, life = 0.4) {
    const gy = this._groundY(p.x, p.z);
    this._decal(DECAL_GLOW, p.x, gy + 0.06, p.z, radius, life, color, 1.4);
  }

  /** Fireball + rolling smoke + sparks + chips + scorch (+ lingering flames near the ground). */
  explosion(p, o = {}) {
    const px = p.x,
      py = p.y,
      pz = p.z;
    const radius = o.radius ?? 6;
    const s = Math.min(Math.max(radius / 6, 0.4), 2.4) * (o.scale ?? 1);
    const Q = this.Q;
    const P = this._ps;
    const gy = this._groundY(px, pz);
    const nF = Math.ceil(14 * Q * Math.pow(s, 0.7));
    for (let k = 0; k < nF; k++) {
      _v.set(Math.random() * 2 - 1, Math.random() * 1.4 - 0.3, Math.random() * 2 - 1).normalize();
      const sp = rnd(3, 9) * s;
      P.x = px + _v.x * 0.4 * s;
      P.y = Math.max(py + _v.y * 0.4 * s, gy + 0.3);
      P.z = pz + _v.z * 0.4 * s;
      P.vx = _v.x * sp;
      P.vy = _v.y * sp + 2;
      P.vz = _v.z * sp;
      P.s0 = rnd(1.6, 2.8) * s;
      P.s1 = P.s0 * rnd(1.5, 2.0);
      P.life = rnd(0.45, 0.85) * (0.8 + 0.2 * s);
      P.r = 1;
      P.g = rnd(0.75, 0.95);
      P.b = rnd(0.55, 0.75);
      P.a = 1;
      P.fire = 1;
      P.drag = 3.5;
      P.rise = 2.5;
      P.wind = 0.3;
      P.fadeIn = 0;
      P.gy = gy;
      P.rot = rnd(-0.3, 0.3);
      P.rs = 0;
      this._spawnPuff();
    }
    const nS = Math.ceil(16 * Q * s);
    for (let k = 0; k < nS; k++) {
      _v.set(Math.random() * 2 - 1, Math.random() * 0.8, Math.random() * 2 - 1).normalize();
      const sp = rnd(2, 6) * s;
      P.x = px + _v.x * s;
      P.y = Math.max(py + _v.y * s, gy + 0.5);
      P.z = pz + _v.z * s;
      P.vx = _v.x * sp;
      P.vy = _v.y * sp + rnd(1, 3);
      P.vz = _v.z * sp;
      P.s0 = rnd(1.6, 2.4) * s;
      P.s1 = rnd(6, 9) * s;
      P.life = rnd(3, 6) * (0.8 + 0.3 * s);
      const v = rnd(0.12, 0.24);
      P.r = v * 1.05;
      P.g = v;
      P.b = v * 0.95;
      P.a = 0.75;
      P.fire = 0;
      P.drag = 1.2;
      P.rise = rnd(1.5, 3);
      P.wind = 1;
      P.fadeIn = 0.12;
      P.gy = gy;
      P.rot = Math.random() * 6.283;
      P.rs = rnd(-0.3, 0.3);
      this._spawnPuff();
    }
    _v2.set(px, py, pz);
    this.sparks(_v2, { count: Math.ceil(26 * s), speed: 16 * Math.sqrt(s), color: 0xffb050, life: 0.8 });
    this.debris(_v2, { count: Math.ceil(12 * s), speed: 12 * Math.sqrt(s), color: 0x3c3834, size: 0.16 * Math.sqrt(s) });
    if (o.scorch !== false && py - gy < radius * 0.7) {
      this._decal(DECAL_SCORCH, px, gy + 0.035, pz, radius * 0.85, rnd(10, 14), 0xffffff, 0.95);
      this._decal(DECAL_GLOW, px, gy + 0.06, pz, radius * 1.4, 0.45, 0xffa050, 1.6);
    }
    if (o.linger !== false && py - gy < 2.5) this._emitter(_v.set(px, gy, pz), { size: 0.6 + 0.35 * s, duration: 2.5 + 2 * s, auto: true }, 0);
  }

  /** Big rolling dust cloud for a building collapse: ground-hugging ring + rising column. */
  dustColumn(base, width = 14, height = 30, color = 0x8f877b) {
    const W = Math.min(Math.max(width, 4), 45);
    const H = Math.min(Math.max(height, 4), 120);
    const n = Math.ceil(60 * this.Q);
    _c.set(color);
    const cr = _c.r,
      cg = _c.g,
      cb = _c.b;
    const P = this._ps;
    const bx = base.x,
      bz = base.z;
    const gy = this._groundY(bx, bz);
    const out = Math.sqrt(W / 15);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * 6.283;
      const ring = k < n * 0.6;
      const r = ring ? W * rnd(0.3, 0.7) : W * rnd(0, 0.4);
      const ca = Math.cos(a),
        sa = Math.sin(a);
      P.x = bx + ca * r;
      P.z = bz + sa * r;
      if (ring) {
        const sp = rnd(4, 10) * out;
        P.y = gy + rnd(0.5, 2.5);
        P.vx = ca * sp;
        P.vy = rnd(0.3, 2);
        P.vz = sa * sp;
        P.s0 = W * rnd(0.25, 0.4);
        P.s1 = W * rnd(0.7, 1.1);
        P.life = rnd(5, 9);
        P.rise = rnd(0.4, 1.2);
      } else {
        P.y = gy + Math.random() * H * 0.6;
        P.vx = ca * rnd(0.5, 2);
        P.vy = rnd(2, 5);
        P.vz = sa * rnd(0.5, 2);
        P.s0 = W * rnd(0.3, 0.45);
        P.s1 = W * rnd(0.8, 1.2);
        P.life = rnd(6, 10);
        P.rise = rnd(1, 2.2);
      }
      const v = rnd(0.8, 1.06);
      P.r = cr * v;
      P.g = cg * v;
      P.b = cb * v;
      P.a = 0.72;
      P.fire = 0;
      P.drag = 0.6;
      P.wind = 0.8;
      P.fadeIn = 0.05;
      P.gy = gy;
      P.rot = Math.random() * 6.283;
      P.rs = rnd(-0.15, 0.15);
      this._spawnPuff();
    }
    this.debris(_v.set(bx, gy + 2, bz), { count: 30, speed: 10, size: 0.3, color: 0x77726a, life: 4 });
  }

  // -------------------------------------------------------------------------------- emitters

  _emitter(p, o, type) {
    let em = null;
    for (const e of this.emitters) {
      if (!e.active) {
        em = e;
        break;
      }
    }
    if (!em) {
      // recycle the timed emitter closest to its end (never a continuous one)
      let best = Infinity;
      for (const e of this.emitters) {
        if (e.duration === Infinity) continue;
        const rem = e.duration - e.t;
        if (rem < best) {
          best = rem;
          em = e;
        }
      }
      if (!em) return NULL_HANDLE;
      em.gen++;
    }
    const follow = o.follow ?? null;
    if (follow?.isObject3D) follow.getWorldPosition(em.pos);
    else em.pos.copy(follow ?? p);
    const size = o.size ?? (type ? 1.5 : 1);
    em.active = true;
    em.type = type;
    em.follow = follow;
    em.t = 0;
    em.duration = o.duration ?? (type ? 4 : 3);
    em.stopping = false;
    em.fade = 0;
    em.size = size;
    em.rate = o.rate ?? (type ? 3 : 12 + 8 * size);
    em.smokeRate = o.smoke === false ? 0 : (o.smokeRate ?? (type ? 0 : 2.2 + 1.2 * size));
    em.accF = 0;
    em.accS = 0;
    em.color.set(o.color ?? (type ? 0x3a3633 : 0xffc890));
    em.smokeColor.set(o.smokeColor ?? 0x2c2825);
    em.auto = !!o.auto;
    em.light = o.light !== false;
    em.gy = this._groundY(em.pos.x, em.pos.z);
    const gen = em.gen;
    const handle = {
      stop() {
        if (em.gen === gen) em.stopping = true;
      },
      setPosition(v) {
        if (em.gen === gen) em.pos.copy(v);
        return handle;
      },
      get alive() {
        return em.gen === gen && em.active;
      },
      get position() {
        return em.pos;
      },
    };
    return handle;
  }

  _spawnFlame(em) {
    const P = this._ps;
    const s = em.size;
    const a = Math.random() * 6.283,
      r = Math.sqrt(Math.random()) * s * 0.45;
    P.x = em.pos.x + Math.cos(a) * r;
    P.y = em.pos.y + Math.random() * 0.15 * s;
    P.z = em.pos.z + Math.sin(a) * r;
    P.vx = rnd(-0.3, 0.3);
    P.vy = rnd(0.5, 1.5);
    P.vz = rnd(-0.3, 0.3);
    P.s0 = s * rnd(0.9, 1.4) * (1 - (r / (s + 0.01)) * 0.4);
    P.s1 = P.s0 * rnd(0.35, 0.6);
    P.life = rnd(0.5, 0.85) * Math.sqrt(Math.max(s, 0.3));
    const v = rnd(0.9, 1.05);
    P.r = em.color.r * v;
    P.g = em.color.g * v;
    P.b = em.color.b * v;
    P.a = Math.min(1, em.fade);
    P.fire = 1;
    P.drag = 2;
    P.rise = 2.2 * Math.sqrt(Math.max(s, 0.3));
    P.wind = 0.4;
    P.fadeIn = 0;
    P.gy = em.gy;
    P.rot = rnd(-0.18, 0.18);
    P.rs = 0;
    this._spawnPuff();
  }

  _spawnEmitterSmoke(em) {
    const P = this._ps;
    const s = em.size;
    const fire = em.type === 0;
    P.x = em.pos.x + rnd(-0.3, 0.3) * s;
    P.y = em.pos.y + (fire ? s * rnd(0.9, 1.4) : rnd(0, 0.3) * s);
    P.z = em.pos.z + rnd(-0.3, 0.3) * s;
    P.vx = rnd(-0.4, 0.4);
    P.vy = rnd(0.8, 1.6);
    P.vz = rnd(-0.4, 0.4);
    P.s0 = s * rnd(1.0, 1.4);
    P.s1 = s * rnd(3.5, 5);
    P.life = rnd(2.5, 4.5);
    const c = fire ? em.smokeColor : em.color;
    const v = rnd(0.85, 1.15);
    P.r = c.r * v;
    P.g = c.g * v;
    P.b = c.b * v;
    P.a = 0.55;
    P.fire = 0;
    P.drag = 1.1;
    P.rise = rnd(1.6, 2.6);
    P.wind = 1;
    P.fadeIn = 0.15;
    P.gy = em.gy;
    P.rot = Math.random() * 6.283;
    P.rs = rnd(-0.3, 0.3);
    this._spawnPuff();
  }

  // ------------------------------------------------------------------------------- auto hooks

  _onDamage(e) {
    if (!e || e.noFx || !e.center) return;
    const k = e.kind;
    const t = this.time;
    if (k === 'explosive') {
      this.explosion(e.center, { radius: e.radius ?? 6, scale: (e.power ?? 0) >= 10000 ? 1.25 : 1 });
    } else if (k === 'fire') {
      if (t - this._thr.fire < 0.05) return;
      this._thr.fire = t;
      this._autoFire(e);
    } else if (k === 'electric' || k === 'energy') {
      if (t - this._thr.spark < 0.06) return;
      this._thr.spark = t;
      this.sparks(e.center, { count: 8, color: k === 'electric' ? 0xa8f0ff : 0xfff0c0, speed: 10, life: 0.4 });
    }
  }

  _autoFire(e) {
    const c = e.center;
    const dur = e.ignite ? 3.5 : 1.8;
    const size = Math.min(Math.max(0.45 + (e.power ?? 500) / 3000, 0.5), 1.8);
    let near = null,
      nd = 2.2 * 2.2,
      autos = 0,
      oldest = null;
    for (const em of this.emitters) {
      if (!em.active || !em.auto || em.type !== 0) continue;
      autos++;
      const d = em.pos.distanceToSquared(c);
      if (d < nd) {
        nd = d;
        near = em;
      }
      if (!oldest || em.t > oldest.t) oldest = em;
    }
    if (near) {
      near.duration = Math.max(near.duration, near.t + dur);
      near.stopping = false;
      near.size = Math.min(2, Math.max(near.size, size));
      return;
    }
    if (autos >= this.caps.auto && oldest) {
      // move the oldest auto fire here instead of growing the count
      oldest.pos.copy(c);
      oldest.gy = this._groundY(c.x, c.z);
      oldest.t = 0;
      oldest.duration = dur;
      oldest.stopping = false;
      oldest.size = size;
      return;
    }
    this._emitter(c, { size, duration: dur, auto: true }, 0);
  }

  _onCollapse(e) {
    const b = e?.destructible;
    const base = b?.pos ?? e?.position;
    if (!base) return;
    const W = b ? Math.max(b.w ?? 12, b.d ?? 12) : 14;
    this.dustColumn(base, W, b?.h ?? 25);
    this.shake(0.6, 0.6);
  }

  _onBuildingDamaged(e) {
    if (!e?.position || (e.power ?? 0) < 400) return;
    const k = e.kind;
    if (k === 'fire' || k === 'ice') return;
    if (this.time - this._thr.chip < 0.06) return;
    this._thr.chip = this.time;
    this.debris(e.position, { count: Math.min(4 + e.power / 800, 12), speed: 8, size: 0.14, color: 0x8d8a84, life: 2.5 });
  }

  // ------------------------------------------------------------------------------------ update

  update(dt) {
    this.time += dt;
    this._steals = 0;
    const game = this.game;
    const cam = game.camera;
    if (cam) {
      const me = cam.matrixWorld;
      this.uCamR.value.setFromMatrixColumn(me, 0).normalize();
      this.uCamU.value.setFromMatrixColumn(me, 1).normalize();
      _camF.setFromMatrixColumn(me, 2).normalize().negate();
      _camP.setFromMatrixPosition(me);
    }
    const nf = game.world?.nightFactor ?? 0;
    this.uAmb.value.set(0.95 - nf * 0.78, 0.93 - nf * 0.74, 0.9 - nf * 0.64);

    this._updateEmitters(dt);
    this._updateStreaks(dt);
    this._updatePuffs(dt, game.weather?.wind ?? ZERO);
    this._updateChips(dt);
    this._updateDecals(dt);

    for (let i = 0; i < this.lights.length; i++) {
      const l = this.lights[i];
      if (!l.light.visible) continue;
      l.t += dt;
      const k = l.t / l.life;
      if (k >= 1) {
        l.light.visible = false;
        l.light.intensity = 0;
        continue;
      }
      l.light.intensity = l.intensity * (1 - k);
    }
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.t += dt;
      if (t.t >= t.life) {
        t.b.visible = false;
        this.tracerFree.push(t.b);
        this.tracers.splice(i, 1);
      } else {
        const w = t.width * (1 - t.t / t.life);
        t.b.mesh.scale.x = t.b.mesh.scale.y = Math.max(w, 0.001);
      }
    }
    if (this.shakeTime > 0) {
      this.shakeTime -= dt;
      if (this.shakeTime <= 0) this.shakeAmt = 0;
    }
  }

  _updateEmitters(dt) {
    const Q = this.Q;
    let nearest = null,
      nd = 70 * 70;
    for (let i = 0; i < this.emitters.length; i++) {
      const em = this.emitters[i];
      if (!em.active) continue;
      const f = em.follow;
      if (f) {
        if (f.isObject3D) f.getWorldPosition(em.pos);
        else em.pos.copy(f);
      }
      em.t += dt;
      if (em.t >= em.duration) em.stopping = true;
      if (em.stopping) {
        em.fade -= dt / 0.6;
        if (em.fade <= 0) {
          em.active = false;
          em.follow = null;
          em.gen++;
          continue;
        }
      } else em.fade = Math.min(1, em.fade + dt / 0.25);
      if (em.type === 0) {
        em.accF += em.rate * Q * dt * em.fade;
        for (let g = 0; em.accF >= 1 && g < 8; g++) {
          em.accF -= 1;
          this._spawnFlame(em);
        }
        if (em.accF > 1) em.accF = 0;
        if (em.light && em.size >= 0.5) {
          const d = em.pos.distanceToSquared(_camP);
          if (d < nd) {
            nd = d;
            nearest = em;
          }
        }
      }
      const sr = em.type === 0 ? em.smokeRate : em.rate;
      em.accS += sr * (0.5 + 0.5 * Q) * dt * (0.4 + 0.6 * Math.max(em.fade, 0));
      for (let g = 0; em.accS >= 1 && g < 4; g++) {
        em.accS -= 1;
        this._spawnEmitterSmoke(em);
      }
      if (em.accS > 1) em.accS = 0;
    }
    // flickering firelight from the closest fire (re-uses the flash light pool; skipped on low)
    this._lightT -= dt;
    if (nearest && this.qualityLevel !== 'low' && this._lightT <= 0) {
      this._lightT = 0.11;
      const s = nearest.size;
      this.flash(_v.set(nearest.pos.x, nearest.pos.y + s * 0.8, nearest.pos.z), 0xff7a2a, (6 + 8 * s) * nearest.fade * rnd(0.7, 1.25), 8 + s * 8, 0.16);
    }
  }

  _updateStreaks(dt) {
    const cap = this.sCap;
    const P = this.sPos,
      V = this.sVel,
      C = this.sCol;
    const gP = this.sgPos.array,
      gV = this.sgVel.array,
      gC = this.sgCol.array,
      gA = this.sgAdd.array;
    let n = 0;
    for (let i = 0; i < cap; i++) {
      if (this.sLife[i] <= 0) continue;
      this.sLife[i] -= dt;
      if (this.sLife[i] <= 0) continue;
      const i3 = i * 3;
      const k = this.sLife[i] / this.sMax[i];
      const dr = this.sDrag[i];
      if (dr > 0) {
        const f = Math.max(0, 1 - dr * dt);
        V[i3] *= f;
        V[i3 + 1] *= f;
        V[i3 + 2] *= f;
      }
      V[i3 + 1] -= this.sGrav[i] * dt;
      P[i3] += V[i3] * dt;
      P[i3 + 1] += V[i3 + 1] * dt;
      P[i3 + 2] += V[i3 + 2] * dt;
      const gy = this.sGy[i] + 0.04;
      if (P[i3 + 1] < gy) {
        P[i3 + 1] = gy;
        if (V[i3 + 1] < 0) {
          V[i3 + 1] *= -this.sBounce[i];
          V[i3] *= 0.6;
          V[i3 + 2] *= 0.6;
        }
      }
      let r = C[i3],
        g = C[i3 + 1],
        b = C[i3 + 2],
        size,
        a = this.sAlpha[i];
      if (this.sHeat[i]) {
        // white-hot -> base colour -> dull red as it cools
        const hot = Math.max(0, (k - 0.6) / 0.4);
        const cool = Math.min(1, k / 0.45);
        const boost = 1 + hot * 2;
        r = (r + (1 - r) * hot) * boost * (0.35 + 0.65 * cool);
        g = (g + (1 - g) * hot) * boost * (0.12 + 0.88 * cool * cool);
        b = (b + (1 - b) * hot) * boost * cool * cool;
        size = this.sSize[i] * (0.55 + 0.45 * k);
        a *= Math.min(1, k * 4);
      } else {
        size = this.sSize[i] * k;
        if (!this.sAdd[i]) a *= Math.min(1, k * 3);
      }
      const o4 = n * 4;
      gP[o4] = P[i3];
      gP[o4 + 1] = P[i3 + 1];
      gP[o4 + 2] = P[i3 + 2];
      gP[o4 + 3] = size;
      gV[o4] = V[i3];
      gV[o4 + 1] = V[i3 + 1];
      gV[o4 + 2] = V[i3 + 2];
      gV[o4 + 3] = this.sStreak[i];
      gC[o4] = r;
      gC[o4 + 1] = g;
      gC[o4 + 2] = b;
      gC[o4 + 3] = a;
      gA[n] = this.sAdd[i];
      n++;
    }
    this.streakMesh.geometry.instanceCount = n;
    this.streakMesh.visible = n > 0;
    if (n > 0) {
      markRange(this.sgPos, n);
      markRange(this.sgVel, n);
      markRange(this.sgCol, n);
      markRange(this.sgAdd, n);
    }
  }

  _updatePuffs(dt, wind) {
    const P = this.pPos,
      V = this.pVel,
      C = this.pCol;
    const order = this.pOrder,
      key = this.pKey;
    const wx = wind.x,
      wz = wind.z;
    // simulate + compact the draw-order list
    let m = 0;
    for (let n = 0; n < this.pOrderN; n++) {
      const i = order[n];
      const age = (this.pAge[i] += dt);
      if (age >= this.pLife[i]) {
        this.pAlive[i] = 0;
        this.pFree[this.pFreeN++] = i;
        continue;
      }
      const i3 = i * 3;
      const fd = Math.min(1, this.pDrag[i] * dt);
      const wk = this.pWind[i];
      V[i3] += (wx * wk - V[i3]) * fd;
      V[i3 + 1] += (this.pRise[i] - V[i3 + 1]) * fd;
      V[i3 + 2] += (wz * wk - V[i3 + 2]) * fd;
      P[i3] += V[i3] * dt;
      P[i3 + 1] += V[i3 + 1] * dt;
      P[i3 + 2] += V[i3 + 2] * dt;
      this.pRot[i] += this.pRs[i] * dt;
      order[m] = i;
      key[m] = (P[i3] - _camP.x) * _camF.x + (P[i3 + 1] - _camP.y) * _camF.y + (P[i3 + 2] - _camP.z) * _camF.z;
      m++;
    }
    this.pOrderN = m;
    // insertion sort far -> near (order persists between frames, so this is ~linear)
    for (let a = 1; a < m; a++) {
      const ki = key[a],
        oi = order[a];
      let b = a - 1;
      while (b >= 0 && key[b] < ki) {
        key[b + 1] = key[b];
        order[b + 1] = order[b];
        b--;
      }
      key[b + 1] = ki;
      order[b + 1] = oi;
    }
    const gA = this.pgA.array,
      gB = this.pgB.array,
      gC = this.pgC.array;
    for (let n = 0; n < m; n++) {
      const i = order[n];
      const i3 = i * 3;
      const k = this.pAge[i] / this.pLife[i];
      const fire = this.pFire[i];
      const e = 1 - (1 - k) * (1 - k);
      const size = this.pS0[i] + (this.pS1[i] - this.pS0[i]) * e;
      let a, r, g, b, cell;
      if (fire) {
        a = this.pA[i] * Math.min(1, k / 0.08) * (1 - Math.pow(k, 1.6));
        r = C[i3] * (1 - 0.3 * k);
        g = C[i3 + 1] * (1 - 0.7 * k);
        b = C[i3 + 2] * (1 - 0.9 * k);
        cell = 8 + ((Math.floor(this.pAge[i] * FLAME_FPS) + this.pCell[i]) % 8);
      } else {
        const fi = this.pFadeIn[i];
        a = this.pA[i] * (fi > 0 ? Math.min(1, k / fi) : 1) * (1 - sstep(0.3, 1, k));
        r = C[i3];
        g = C[i3 + 1];
        b = C[i3 + 2];
        cell = this.pCell[i];
      }
      const o4 = n * 4;
      gA[o4] = P[i3];
      gA[o4 + 1] = P[i3 + 1];
      gA[o4 + 2] = P[i3 + 2];
      gA[o4 + 3] = size;
      gB[o4] = r;
      gB[o4 + 1] = g;
      gB[o4 + 2] = b;
      gB[o4 + 3] = a;
      gC[o4] = this.pRot[i];
      gC[o4 + 1] = cell;
      gC[o4 + 2] = fire;
      gC[o4 + 3] = this.pGy[i];
    }
    this.puffMesh.geometry.instanceCount = m;
    this.puffMesh.visible = m > 0;
    if (m > 0) {
      markRange(this.pgA, m);
      markRange(this.pgB, m);
      markRange(this.pgC, m);
    }
  }

  _updateChips(dt) {
    const P = this.cPos,
      V = this.cVel,
      R = this.cRot,
      W = this.cAv,
      C = this.cCol;
    const mArr = this.chipMesh.instanceMatrix.array,
      cArr = this.chipMesh.instanceColor.array;
    let n = 0;
    for (let i = 0; i < this.cCap; i++) {
      if (this.cLife[i] <= 0) continue;
      this.cLife[i] -= dt;
      if (this.cLife[i] <= 0) continue;
      const i3 = i * 3;
      V[i3 + 1] -= 20 * dt;
      P[i3] += V[i3] * dt;
      P[i3 + 1] += V[i3 + 1] * dt;
      P[i3 + 2] += V[i3 + 2] * dt;
      const sz = this.cSize[i];
      const gy = this.cGy[i] + sz * 0.3;
      if (P[i3 + 1] < gy) {
        P[i3 + 1] = gy;
        if (V[i3 + 1] < 0) V[i3 + 1] *= -0.3;
        const f = Math.max(0, 1 - 8 * dt);
        V[i3] *= f;
        V[i3 + 2] *= f;
        W[i3] *= f;
        W[i3 + 1] *= f;
        W[i3 + 2] *= f;
      }
      R[i3] += W[i3] * dt;
      R[i3 + 1] += W[i3 + 1] * dt;
      R[i3 + 2] += W[i3 + 2] * dt;
      const k = this.cLife[i] / this.cMax[i];
      const s = sz * Math.min(1, k * 5);
      _e.set(R[i3], R[i3 + 1], R[i3 + 2]);
      _q.setFromEuler(_e);
      _s.set(s, s * 0.45, s * 0.8);
      _v.set(P[i3], P[i3 + 1], P[i3 + 2]);
      _m.compose(_v, _q, _s);
      _m.toArray(mArr, n * 16);
      cArr[n * 3] = C[i3];
      cArr[n * 3 + 1] = C[i3 + 1];
      cArr[n * 3 + 2] = C[i3 + 2];
      n++;
    }
    this.chipMesh.count = n;
    this.chipMesh.visible = n > 0;
    if (n > 0) {
      markRange(this.chipMesh.instanceMatrix, n);
      markRange(this.chipMesh.instanceColor, n);
    }
  }

  _updateDecals(dt) {
    for (let i = 0; i < this.dCap; i++) {
      if (!this.dAlive[i]) continue;
      this.dT[i] += dt;
      if (this.dT[i] >= this.dLife[i]) this.dAlive[i] = 0;
    }
    const gA = this.dgA.array,
      gB = this.dgB.array,
      gC = this.dgC.array;
    let n = 0;
    // pass 0: alpha-blended scorch marks; pass 1: additive rings/glows drawn over them
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < this.dCap; i++) {
        if (!this.dAlive[i]) continue;
        const type = this.dType[i];
        if ((type === DECAL_SCORCH) !== (pass === 0)) continue;
        const k = this.dT[i] / this.dLife[i];
        const R0 = this.dR[i];
        let rad, a;
        if (type === DECAL_RING) {
          rad = R0 * (0.1 + 0.9 * Math.sqrt(k));
          a = Math.pow(1 - k, 1.2);
        } else if (type === DECAL_GLOW) {
          rad = R0 * (0.6 + 0.4 * k);
          a = (1 - k) * (1 - k);
        } else {
          rad = R0;
          a = Math.min(1, k / 0.02) * (k > 0.6 ? (1 - k) / 0.4 : 1);
        }
        const i3 = i * 3,
          o4 = n * 4;
        gA[o4] = this.dPos[i3];
        gA[o4 + 1] = this.dPos[i3 + 1];
        gA[o4 + 2] = this.dPos[i3 + 2];
        gA[o4 + 3] = rad;
        gB[o4] = this.dCol[i3];
        gB[o4 + 1] = this.dCol[i3 + 1];
        gB[o4 + 2] = this.dCol[i3 + 2];
        gB[o4 + 3] = a * this.dA[i];
        gC[o4] = this.dRot[i];
        gC[o4 + 1] = type;
        gC[o4 + 2] = type === DECAL_SCORCH ? 0 : 1;
        gC[o4 + 3] = 0;
        n++;
      }
    }
    this.decalMesh.geometry.instanceCount = n;
    this.decalMesh.visible = n > 0;
    if (n > 0) {
      markRange(this.dgA, n);
      markRange(this.dgB, n);
      markRange(this.dgC, n);
    }
  }

  dispose() {
    const s = this.game.scene;
    for (const m of [this.streakMesh, this.puffMesh, this.decalMesh, this.chipMesh]) {
      s.remove(m);
      m.geometry.dispose();
      m.material.dispose();
    }
    this.puffTex.dispose();
    this.decalTex.dispose();
    for (const l of this.lights) s.remove(l.light);
    for (const t of this.tracers) t.b.dispose();
    for (const b of this.tracerFree) b.dispose();
    this.beamGeo.dispose();
  }
}

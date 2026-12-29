import * as THREE from 'three';
import { mergeGeometries, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Road vehicles lofted from side profiles (no asset files). One geometry + one shared material per
 * variant, so a variant is a single instanced draw call. Per-vertex attributes:
 *   color   base colour
 *   aPaint  1 = body paint (multiplied by the instance colour), 0 = glass / tyres / trim / lamps
 *   aSurf   (roughness, metalness, night glow)
 * Frame: forward = +x, right = +z, ground at y = 0.
 */

export const PAINTS = [0xb3221c, 0x1d4f9c, 0xdfe1e3, 0x16181a, 0x8a8f96, 0x55606b, 0x23503a, 0x641a22, 0xb65a1e, 0x3f6f96, 0xc3c7cb, 0xf0f0ee];

/** Side profile per variant; x positions in metres from the centre. */
const SPECS = {
  sedan: { L: 4.6, W: 1.84, H: 1.43, nose: 0.66, hood: 0.88, belt: 0.93, trunk: 1.0, cowl: 0.95, rf: 0.2, rr: -0.8, rear: -1.55, axleF: 1.42, axleR: -1.38, r: 0.33 },
  hatch: { L: 4.15, W: 1.8, H: 1.5, nose: 0.68, hood: 0.92, belt: 0.96, trunk: 0.98, cowl: 0.95, rf: 0.25, rr: -1.25, rear: -1.95, axleF: 1.3, axleR: -1.3, r: 0.32 },
  suv: { L: 4.6, W: 1.94, H: 1.76, nose: 0.86, hood: 1.12, belt: 1.17, trunk: 1.18, cowl: 1.0, rf: 0.35, rr: -1.75, rear: -2.18, axleF: 1.45, axleR: -1.4, r: 0.39 },
  van: { L: 4.9, W: 1.98, H: 2.12, nose: 0.88, hood: 1.1, belt: 1.2, trunk: 1.2, cowl: 1.9, rf: 1.25, rr: -2.3, rear: -2.4, axleF: 1.55, axleR: -1.45, r: 0.37, cargo: true },
  taxi: { base: 'sedan', paint: 0xf0b814, sign: true },
  police: { base: 'sedan', paint: 0xeeeeee, police: true },
};
export const VARIANTS = Object.keys(SPECS);
const WEIGHTS = [0.3, 0.2, 0.25, 0.1, 0.1, 0.05];

export function pickVariant(r = Math.random()) {
  for (let i = 0; i < VARIANTS.length; i++) if ((r -= WEIGHTS[i]) <= 0) return VARIANTS[i];
  return VARIANTS[0];
}
export const paintFor = (variant, r = Math.random()) => SPECS[variant].paint ?? PAINTS[(r * PAINTS.length) | 0];
export const specOf = (variant) => (SPECS[variant].base ? { ...SPECS[SPECS[variant].base], ...SPECS[variant] } : SPECS[variant]);

// surfaces: [colour, paint, roughness, metalness, glow]
const PAINT = [0xffffff, 1, 0.24, 0.4, 0];
const PBLACK = [0x101114, 1, 0.26, 0.4, 0];
const GLASS = [0x16222c, 0, 0.05, 0.85, 0];
const BLACK = [0x0c0d0e, 0, 0.55, 0.2, 0];
const TYRE = [0x101011, 0, 0.9, 0, 0];
const RIM = [0xb9bec4, 0, 0.28, 0.9, 0];
const CHROME = [0xd8dce0, 0, 0.18, 1, 0];
const HEAD = [0xfff4d8, 0, 0.1, 0.3, 1];
const TAIL = [0x8c0d08, 0, 0.15, 0.2, 0.8];
const AMBER = [0xc87010, 0, 0.2, 0.2, 0.3];
const PLATE = [0xe8e8e0, 0, 0.5, 0, 0];
const SIGN = [0xffe7a0, 0, 0.3, 0, 0.6];
const RED = [0xd0140c, 0, 0.15, 0.2, 1];
const BLUE = [0x1038e0, 0, 0.15, 0.2, 1];

const _c = new THREE.Color();
function finish(geo, surf) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (g.attributes.uv) g.deleteAttribute('uv');
  const n = g.attributes.position.count;
  const [hex, paint, rough, metal, glow] = surf;
  _c.set(hex);
  const col = new Float32Array(n * 3), p = new Float32Array(n), s = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    col.set([_c.r, _c.g, _c.b], i * 3);
    p[i] = paint;
    s.set([rough, metal, glow], i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aPaint', new THREE.BufferAttribute(p, 1));
  g.setAttribute('aSurf', new THREE.BufferAttribute(s, 3));
  return g;
}

const box = (w, h, d, surf, x, y, z, ry = 0) => {
  const g = new THREE.BoxGeometry(w, h, d);
  if (ry) g.rotateY(ry);
  return finish(g.translate(x, y, z), surf);
};

/** Triangle strip between consecutive cross-sections. rings[i] = [[x,y,z], ...]; surfAt(i, k) picks the band. */
function loft(rings, surfAt, parts, caps = true) {
  const buckets = new Map();
  const tri = (surf, a, b, c) => {
    let arr = buckets.get(surf);
    if (!arr) buckets.set(surf, (arr = []));
    arr.push(...a, ...b, ...c);
  };
  for (let i = 0; i < rings.length - 1; i++) {
    const A = rings[i], B = rings[i + 1];
    for (let k = 0; k < A.length - 1; k++) {
      const s = surfAt(i, k);
      // rings run from the +z skirt over the top to the -z skirt, stations towards +x
      tri(s, A[k], B[k], B[k + 1]);
      tri(s, A[k], B[k + 1], A[k + 1]);
    }
  }
  if (caps) {
    for (const [i, front] of [[0, false], [rings.length - 1, true]]) {
      const R = rings[i];
      const s = surfAt(Math.min(i, rings.length - 2), -1);
      for (let k = 1; k < R.length - 1; k++) {
        if (front) tri(s, R[0], R[k + 1], R[k]);
        else tri(s, R[0], R[k], R[k + 1]);
      }
    }
  }
  for (const [surf, pos] of buckets) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    parts.push(finish(g, surf));
  }
}

function lerpProfile(pts, x) {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    if (x <= x1) {
      const [x0, y0] = pts[i - 1];
      return y0 + ((x - x0) / (x1 - x0 || 1)) * (y1 - y0);
    }
  }
  return pts[pts.length - 1][1];
}

/** side = ±1: which z direction the rim face looks. Wheel centre at (x, r, z). */
function wheelParts(r, width, side, x, z, parts) {
  const prof = [[r * 0.64, -width / 2], [r * 0.9, -width / 2], [r, -width * 0.3], [r, width * 0.3], [r * 0.9, width / 2], [r * 0.64, width / 2]]
    .map(([a, b]) => new THREE.Vector2(a, b));
  const at = (g) => g.translate(x, r, z);
  const turn = side > 0 ? 0 : Math.PI;
  parts.push(finish(at(new THREE.LatheGeometry(prof, 14).rotateX(Math.PI / 2)), TYRE));
  const face = side * (width / 2 - 0.02);
  parts.push(finish(at(new THREE.CircleGeometry(r * 0.66, 14).rotateY(turn).translate(0, 0, face - side * 0.03)), BLACK));
  parts.push(finish(at(new THREE.RingGeometry(r * 0.52, r * 0.65, 14).rotateY(turn).translate(0, 0, face)), RIM));
  for (let i = 0; i < 5; i++) {
    const g = new THREE.BoxGeometry(r * 0.56, r * 0.14, 0.025).translate(r * 0.28, 0, 0);
    g.rotateZ((i / 5) * Math.PI * 2 + 0.3).translate(0, 0, face - side * 0.008);
    parts.push(finish(at(g), RIM));
  }
  parts.push(finish(at(new THREE.CircleGeometry(r * 0.16, 8).rotateY(turn).translate(0, 0, face + side * 0.012)), CHROME));
}

export const WHEEL_RADIUS = 0.35;
let wheelGeo = null;
/** A single wheel centred on its axle (spun by Traffic); detailed on both faces. */
export function wheelGeometry() {
  if (wheelGeo) return wheelGeo;
  const parts = [];
  wheelParts(WHEEL_RADIUS, 0.25, 1, 0, 0, parts);
  const g = mergeGeometries(parts, false).translate(0, -WHEEL_RADIUS, 0);
  wheelGeo = mergeGeometries([g, g.clone().rotateY(Math.PI)], false);
  wheelGeo.computeBoundingSphere();
  return wheelGeo;
}

export function wheelPositions(variant) {
  const s = specOf(variant);
  const z = s.W / 2 - 0.13;
  return [[s.axleF, s.r, z], [s.axleF, s.r, -z], [s.axleR, s.r, z], [s.axleR, s.r, -z]];
}

const bodyCache = new Map();
/** Vehicle body; withWheels merges static wheels (parked / wrecked cars). */
export function vehicleGeometry(variant, withWheels = true) {
  const key = `${variant}:${+withWheels}`;
  if (bodyCache.has(key)) return bodyCache.get(key);
  const s = specOf(variant);
  const parts = [];
  const hl = s.L / 2, hw = s.W / 2, arch = s.r + 0.07;
  const clear = s.r - 0.08;

  // ---- lower body: nose -> hood -> belt -> tail
  const top = [[-hl, s.trunk - 0.2], [-hl + 0.12, s.trunk - 0.03], [s.rear - 0.05, s.trunk], [s.rear + 0.3, s.belt], [s.cowl - 0.1, s.belt], [s.cowl + 0.15, s.hood + 0.04], [hl - 0.5, s.hood - 0.07], [hl - 0.14, s.nose + 0.07], [hl, s.nose - 0.08]];
  const under = [[-hl, clear + 0.22], [-hl + 0.3, clear], [hl - 0.3, clear], [hl, clear + 0.16]];
  const wide = [[-hl, hw * 0.82], [-hl + 0.22, hw * 0.95], [-hl + 0.7, hw], [hl - 0.8, hw], [hl - 0.25, hw * 0.93], [hl, hw * 0.76]];
  const xs = new Set();
  for (const [x] of [...top, ...under, ...wide]) xs.add(+x.toFixed(3));
  for (const ax of [s.axleF, s.axleR]) for (const t of [-1, -0.93, -0.72, -0.4, 0, 0.4, 0.72, 0.93, 1]) xs.add(+(ax + t * arch).toFixed(3));
  const stations = [...xs].filter((x) => x >= -hl && x <= hl).sort((a, b) => a - b);
  const archY = (x) => {
    let y = 0;
    for (const ax of [s.axleF, s.axleR]) {
      const d = Math.abs(x - ax);
      if (d < arch) y = Math.max(y, s.r + Math.sqrt(arch * arch - d * d));
    }
    return y;
  };
  const rings = stations.map((x) => {
    const w = lerpProfile(wide, x), yt = lerpProfile(top, x);
    const yu = lerpProfile(under, x);
    const yb = Math.max(yu, archY(x));
    const mid = Math.max(yb + 0.05, yu + 0.2);
    const sh = Math.max(yt - 0.1, mid + 0.02);
    const tp = Math.max(yt, sh + 0.01);
    const half = [[w * 0.93, yb], [w * 0.985, yb + 0.025], [w, mid], [w * 0.985, sh], [w * 0.9, tp]];
    const ring = half.map(([z, y]) => [x, y, z]);
    ring.push([x, tp + 0.035, 0]);
    for (let i = half.length - 1; i >= 0; i--) ring.push([x, half[i][1], -half[i][0]]);
    return ring;
  });
  const police = !!s.police;
  loft(rings, (i, k) => {
    const x = stations[i];
    if (police && (k === 1 || k === 2 || k === 7 || k === 8) && x > s.axleR + arch - 0.05 && x < s.axleF - arch) return PBLACK;
    return PAINT;
  }, parts);
  // dark underbody so the wheel wells are not see-through
  parts.push(box(s.L - 0.5, 0.3, s.W - 0.6, BLACK, 0, clear + 0.17, 0));

  // ---- greenhouse
  const roofW = hw * (s.cargo ? 0.93 : 0.72), beltW = hw * 0.9;
  const mid = (s.rr + s.rf) / 2;
  const sorted = [...new Set([s.rear, s.rr, mid - 0.05, mid + 0.05, s.rf - 0.08, s.rf, s.cowl])].sort((a, b) => a - b);
  const roofY = [[s.rear, s.belt + 0.04], [s.rr, s.H - 0.07], [mid, s.H], [s.rf, s.H - 0.06], [s.cowl, s.belt + 0.04]];
  const gRings = sorted.map((x) => {
    const y = lerpProfile(roofY, x);
    const k = THREE.MathUtils.clamp((y - s.belt) / (s.H - 0.07 - s.belt), 0, 1);
    const w = beltW + (roofW - beltW) * k;
    const b = s.belt - 0.02;
    const rail = Math.max(b, y - 0.08);
    const half = [[beltW + 0.004, b], [w + 0.004, rail], [w * 0.9, Math.max(rail, y - 0.012)]];
    const ring = half.map(([z, yy]) => [x, yy, z]);
    ring.push([x, y + 0.02, 0]);
    for (let i = half.length - 1; i >= 0; i--) ring.push([x, half[i][1], -half[i][0]]);
    return ring;
  });
  loft(gRings, (i, k) => {
    const x0 = sorted[i], x1 = sorted[i + 1];
    const slant = x0 >= s.rf - 1e-3 || x1 <= s.rr + 1e-3;
    const side = k === 0 || k === 5;
    if (slant) return side || (s.cargo && x1 <= s.rr + 1e-3) ? PAINT : GLASS; // pillars / screens
    if (side) {
      const pillar = Math.abs((x0 + x1) / 2 - mid) < 0.07 || x0 >= s.rf - 0.09;
      if (pillar) return BLACK;
      return s.cargo && x1 < s.rf - 0.1 ? PAINT : GLASS;
    }
    return PAINT;
  }, parts, false);

  // ---- details
  const nose = lerpProfile(wide, hl - 0.05), tail = lerpProfile(wide, -hl + 0.05);
  const headY = s.nose - 0.09;
  for (const z of [-1, 1]) {
    parts.push(box(0.09, 0.1, 0.34, HEAD, hl - 0.025, headY, z * (nose - 0.22), z * 0.16));
    parts.push(box(0.08, 0.05, 0.12, AMBER, hl - 0.035, headY - 0.12, z * (nose - 0.1), z * 0.2));
    parts.push(box(0.07, s.cargo ? 0.5 : 0.13, s.cargo ? 0.12 : 0.36, TAIL, -hl + 0.02, s.trunk - (s.cargo ? 0.05 : 0.22), z * (tail - (s.cargo ? 0.08 : 0.2))));
    // wing mirrors
    parts.push(box(0.13, 0.11, 0.2, PAINT, s.cowl - 0.14, s.belt + 0.08, z * (hw + 0.06)));
    // side skirts + door handles + shut lines
    parts.push(box(s.axleF - s.axleR - 2 * arch, 0.09, 0.05, BLACK, (s.axleF + s.axleR) / 2, clear + 0.05, z * (hw - 0.02)));
    for (const x of [mid + 0.18, s.rr + 0.14]) parts.push(box(0.14, 0.028, 0.02, CHROME, x, s.belt - 0.14, z * (hw * 0.99)));
    for (const x of [s.cowl - 0.14, mid - 0.02, s.rr - 0.1]) {
      if (x < s.axleR + arch) continue;
      parts.push(box(0.012, s.belt - clear - 0.24, 0.008, BLACK, x, (s.belt + clear) / 2, z * (hw * 0.997)));
    }
  }
  parts.push(box(0.05, 0.17, nose * 0.8, BLACK, hl - 0.005, headY - 0.03, 0)); // grille
  for (let i = 0; i < 3; i++) parts.push(box(0.012, 0.012, nose * 0.76, CHROME, hl + 0.022, headY - 0.08 + i * 0.05, 0));
  parts.push(box(0.14, 0.13, nose * 1.82, BLACK, hl - 0.07, clear + 0.2, 0)); // bumpers
  parts.push(box(0.14, 0.13, tail * 1.82, BLACK, -hl + 0.07, clear + 0.24, 0));
  parts.push(box(0.02, 0.11, 0.42, PLATE, hl + 0.005, clear + 0.21, 0));
  parts.push(box(0.02, 0.11, 0.42, PLATE, -hl - 0.005, clear + 0.45, 0));
  if (s.sign) {
    parts.push(box(0.5, 0.06, 0.34, BLACK, mid, s.H + 0.04, 0));
    parts.push(box(0.4, 0.17, 0.26, SIGN, mid, s.H + 0.15, 0));
  }
  if (police) {
    parts.push(box(0.34, 0.07, 1.15, BLACK, mid, s.H + 0.05, 0));
    parts.push(box(0.28, 0.11, 0.46, RED, mid, s.H + 0.13, 0.3));
    parts.push(box(0.28, 0.11, 0.46, BLUE, mid, s.H + 0.13, -0.3));
  }
  if (withWheels) for (const [x, , z] of wheelPositions(variant)) wheelParts(s.r, 0.25, Math.sign(z), x, z, parts);

  let geo = mergeGeometries(parts, false);
  geo = toCreasedNormals(geo, 0.62);
  geo.computeBoundingSphere();
  bodyCache.set(key, geo);
  return geo;
}

export const carUniforms = { uNight: { value: 0 } };
let mat = null;
/** One material shared by every vehicle (parked, driving, wrecked). */
export function carMaterial() {
  if (mat) return mat;
  mat = new THREE.MeshStandardMaterial({ vertexColors: true, envMapIntensity: 1.25 });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = carUniforms.uNight;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aPaint;\nattribute vec3 aSurf;\nvarying vec3 vCarSurf;')
      .replace('#include <color_vertex>', '#include <color_vertex>\n#ifdef USE_INSTANCING_COLOR\n\tvColor.rgb = color.rgb * mix( vec3( 1.0 ), instanceColor.rgb, aPaint );\n#endif\n\tvCarSurf = aSurf;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCarSurf;\nuniform float uNight;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vCarSurf.x;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vCarSurf.y;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += diffuseColor.rgb * vCarSurf.z * ( 0.12 + uNight * 2.2 );');
  };
  mat.customProgramCacheKey = () => 'hs-car-v1';
  return mat;
}

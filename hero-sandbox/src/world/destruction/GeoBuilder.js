import * as THREE from 'three';

/** Bucket ids = material group indices of every destruction mesh. */
export const BK = { FACADE: 0, STRUCT: 1, BROKEN: 2 };
const NB = 3;

/**
 * Accumulates quads into buckets (0 = facade, 1 = structure/roof/clutter, 2 = broken faces) and emits a
 * non-indexed BufferGeometry with one group per non-empty bucket (materialIndex = bucket id).
 * Quads are given in a local frame rotated about Y and translated (setFrame) so one builder can write
 * several buildings in world space.
 *
 * Per-vertex surfacing attributes (read by the materials.js shader patch):
 *   aWear vec4 = (tangent coord along the facade, half extent of that facade, roof height (world y), building seed)
 *                 -> edge wear (|a| near half), roofline drips, per-building weathering
 *   aDmg  vec4 = (crack 0..1, scorch 0..1, frost 0..1, metal 0..1)
 * Set the current values with setWear(halfX, halfZ, topY, seed) / setDmg(crack, scorch, ice, metal) before face()/box().
 */
export class GeoBuilder {
  constructor() {
    this.b = [];
    for (let i = 0; i < NB; i++) this.b.push(this._bucket());
    this.setFrame(0, 0, 0, 0);
    this.wear = [0, 1e4, 1e4, 0];
    this.halfX = 1e4;
    this.halfZ = 1e4;
    this.dmg = [0, 0, 0, 0];
  }
  _bucket() {
    const n = 6 * 256;
    return { p: new Float32Array(3 * n), n: new Float32Array(3 * n), uv: new Float32Array(2 * n), c: new Float32Array(3 * n), w: new Float32Array(4 * n), d: new Float32Array(4 * n), v: 0 };
  }
  _grow(B) {
    const g = (a) => {
      const o = new Float32Array(a.length * 2);
      o.set(a);
      return o;
    };
    for (const k of ['p', 'n', 'uv', 'c', 'w', 'd']) B[k] = g(B[k]);
  }
  setFrame(x, y, z, rotY) {
    this.tx = x;
    this.ty = y;
    this.tz = z;
    this.cs = Math.cos(rotY);
    this.sn = Math.sin(rotY);
  }
  /** halfX/halfZ = building half extents along local x / z; topY = world roof height; seed 0..1. */
  setWear(halfX, halfZ, topY, seed) {
    this.halfX = halfX;
    this.halfZ = halfZ;
    this.wear[2] = topY;
    this.wear[3] = seed;
  }
  setDmg(crack = 0, scorch = 0, ice = 0, metal = 0) {
    const d = this.dmg;
    d[0] = crack;
    d[1] = scorch;
    d[2] = ice;
    d[3] = metal;
  }
  vertCount(bucket) {
    return this.b[bucket].v;
  }
  /**
   * Axis-aligned quad on a face of a local box.
   * axis 0/1/2 = x/y/z, sign ±1; (a0,a1) range on the first tangent axis (x:z, y:x, z:x), (b0,b1) on the
   * second (x:y, y:z, z:y), at plane coordinate `w`. uvFn(lx,ly,lz) -> [u,v]; color [r,g,b]. CCW from outside.
   */
  face(bucket, axis, sign, w, a0, a1, b0, b1, color, uvFn) {
    const B = this.b[bucket];
    if ((B.v + 6) * 3 > B.p.length) this._grow(B);
    // corner order (a,b) per axis/sign
    let A0, A1, A2, A3, Bb0, Bb1, Bb2, Bb3;
    if (axis === 0) {
      if (sign > 0) (A0 = a1), (Bb0 = b0), (A1 = a0), (Bb1 = b0), (A2 = a0), (Bb2 = b1), (A3 = a1), (Bb3 = b1);
      else (A0 = a0), (Bb0 = b0), (A1 = a1), (Bb1 = b0), (A2 = a1), (Bb2 = b1), (A3 = a0), (Bb3 = b1);
    } else if (axis === 1) {
      if (sign > 0) (A0 = a0), (Bb0 = b1), (A1 = a1), (Bb1 = b1), (A2 = a1), (Bb2 = b0), (A3 = a0), (Bb3 = b0);
      else (A0 = a0), (Bb0 = b0), (A1 = a1), (Bb1 = b0), (A2 = a1), (Bb2 = b1), (A3 = a0), (Bb3 = b1);
    } else if (sign > 0) (A0 = a0), (Bb0 = b0), (A1 = a1), (Bb1 = b0), (A2 = a1), (Bb2 = b1), (A3 = a0), (Bb3 = b1);
    else (A0 = a1), (Bb0 = b0), (A1 = a0), (Bb1 = b0), (A2 = a0), (Bb2 = b1), (A3 = a1), (Bb3 = b1);
    const cs = this.cs,
      sn = this.sn;
    const lnx = axis === 0 ? sign : 0,
      lny = axis === 1 ? sign : 0,
      lnz = axis === 2 ? sign : 0;
    const nx = lnx * cs + lnz * sn,
      nz = -lnx * sn + lnz * cs;
    const As = [A0, A1, A2, A0, A2, A3],
      Bs = [Bb0, Bb1, Bb2, Bb0, Bb2, Bb3];
    // facade tangent for edge wear: x-faces run along z, z-faces along x; roofs use x
    const half = axis === 0 ? this.halfZ : this.halfX;
    const d = this.dmg;
    for (let q = 0; q < 6; q++) {
      const a = As[q],
        b = Bs[q];
      let x, y, z;
      if (axis === 0) (x = w), (y = b), (z = a);
      else if (axis === 1) (x = a), (y = w), (z = b);
      else (x = a), (y = b), (z = w);
      const i = B.v * 3,
        j = B.v * 2,
        k4 = B.v * 4;
      B.p[i] = this.tx + x * cs + z * sn;
      B.p[i + 1] = this.ty + y;
      B.p[i + 2] = this.tz - x * sn + z * cs;
      B.n[i] = nx;
      B.n[i + 1] = lny;
      B.n[i + 2] = nz;
      if (uvFn) {
        const uv = uvFn(x, y, z);
        B.uv[j] = uv[0];
        B.uv[j + 1] = uv[1];
      } else {
        B.uv[j] = (x + z) * 0.25;
        B.uv[j + 1] = y * 0.25;
      }
      B.c[i] = color[0];
      B.c[i + 1] = color[1];
      B.c[i + 2] = color[2];
      B.w[k4] = axis === 0 ? z : x;
      B.w[k4 + 1] = half;
      B.w[k4 + 2] = this.wear[2];
      B.w[k4 + 3] = this.wear[3];
      B.d[k4] = d[0];
      B.d[k4 + 1] = d[1];
      B.d[k4 + 2] = d[2];
      B.d[k4 + 3] = d[3];
      B.v++;
    }
  }
  /** Full local box (min/max corners) with per-face bucket/color choice. faceSpec(axis, sign) -> {bucket, color, uv} | null */
  box(min, max, faceSpec) {
    for (let axis = 0; axis < 3; axis++) {
      for (const sign of [-1, 1]) {
        const f = faceSpec(axis, sign);
        if (!f) continue;
        const w = sign > 0 ? max[axis] : min[axis];
        const [ta, tb] = axis === 0 ? [2, 1] : axis === 1 ? [0, 2] : [0, 1];
        this.face(f.bucket, axis, sign, w, min[ta], max[ta], min[tb], max[tb], f.color, f.uv);
      }
    }
  }
  /** Simple coloured box in bucket 1 (structure) without a bottom face (roof clutter, rebar). */
  solid(min, max, color, bucket = 1, bottom = false) {
    this.box(min, max, (axis, sign) => (axis === 1 && sign < 0 && !bottom ? null : { bucket, color }));
  }
  build(geo = new THREE.BufferGeometry()) {
    let total = 0;
    for (const B of this.b) total += B.v;
    const cat = (k, n) => {
      const out = new Float32Array(total * n);
      let o = 0;
      for (const B of this.b) {
        out.set(B[k].subarray(0, B.v * n), o);
        o += B.v * n;
      }
      return out;
    };
    geo.setAttribute('position', new THREE.BufferAttribute(cat('p', 3), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(cat('n', 3), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(cat('uv', 2), 2));
    geo.setAttribute('color', new THREE.BufferAttribute(cat('c', 3), 3));
    geo.setAttribute('aWear', new THREE.BufferAttribute(cat('w', 4), 4));
    geo.setAttribute('aDmg', new THREE.BufferAttribute(cat('d', 4), 4));
    geo.clearGroups();
    let start = 0;
    this.b.forEach((B, i) => {
      if (B.v) geo.addGroup(start, B.v, i);
      start += B.v;
    });
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    return geo;
  }
  /** Vertex start offsets of each bucket in the built geometry. */
  offsets() {
    const o = [];
    let s = 0;
    for (const B of this.b) {
      o.push(s);
      s += B.v;
    }
    return o;
  }
}

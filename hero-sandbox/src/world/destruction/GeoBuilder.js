import * as THREE from 'three';

/**
 * Accumulates quads into two buckets (0 = facade material, 1 = structure material) and emits a
 * non-indexed BufferGeometry with two groups. Quads are given in a local frame rotated about Y and
 * translated (setFrame) so one builder can write several buildings in world space.
 */
export class GeoBuilder {
  constructor() {
    this.b = [this._bucket(), this._bucket()];
    this.setFrame(0, 0, 0, 0);
  }
  _bucket() {
    return { p: new Float32Array(3 * 6 * 256), n: new Float32Array(3 * 6 * 256), uv: new Float32Array(2 * 6 * 256), c: new Float32Array(3 * 6 * 256), v: 0 };
  }
  _grow(B) {
    const g = (a) => {
      const o = new Float32Array(a.length * 2);
      o.set(a);
      return o;
    };
    B.p = g(B.p);
    B.n = g(B.n);
    B.uv = g(B.uv);
    B.c = g(B.c);
  }
  setFrame(x, y, z, rotY) {
    this.tx = x;
    this.ty = y;
    this.tz = z;
    this.cs = Math.cos(rotY);
    this.sn = Math.sin(rotY);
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
    for (let q = 0; q < 6; q++) {
      const a = As[q],
        b = Bs[q];
      let x, y, z;
      if (axis === 0) (x = w), (y = b), (z = a);
      else if (axis === 1) (x = a), (y = w), (z = b);
      else (x = a), (y = b), (z = w);
      const i = B.v * 3,
        j = B.v * 2;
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
  build(geo = new THREE.BufferGeometry()) {
    const [f, s] = this.b;
    const nf = f.v,
      ns = s.v;
    const cat = (k, n) => {
      const out = new Float32Array((nf + ns) * n);
      out.set(f[k].subarray(0, nf * n), 0);
      out.set(s[k].subarray(0, ns * n), nf * n);
      return out;
    };
    geo.setAttribute('position', new THREE.BufferAttribute(cat('p', 3), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(cat('n', 3), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(cat('uv', 2), 2));
    geo.setAttribute('color', new THREE.BufferAttribute(cat('c', 3), 3));
    geo.clearGroups();
    geo.addGroup(0, nf, 0);
    geo.addGroup(nf, ns, 1);
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
    return geo;
  }
}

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
    return { p: [], n: [], uv: [], c: [] };
  }
  setFrame(x, y, z, rotY) {
    this.tx = x;
    this.ty = y;
    this.tz = z;
    this.cs = Math.cos(rotY);
    this.sn = Math.sin(rotY);
  }
  vertCount(bucket) {
    return this.b[bucket].p.length / 3;
  }
  /**
   * Axis-aligned quad on a face of a local box.
   * axis 0/1/2 = x/y/z, sign ±1; (a0,a1) range on the first tangent axis, (b0,b1) on the second, at plane coordinate `w`.
   * uvFn(lx,ly,lz) -> [u,v]; color [r,g,b].
   */
  face(bucket, axis, sign, w, a0, a1, b0, b1, color, uvFn) {
    // tangent axes: for x -> (z, y); y -> (x, z); z -> (x, y)
    const P = [];
    const corner = (a, b) => {
      if (axis === 0) return [w, b, a];
      if (axis === 1) return [a, w, b];
      return [a, b, w];
    };
    // CCW when viewed from outside
    let quad;
    if (axis === 0) quad = sign > 0 ? [[a1, b0], [a0, b0], [a0, b1], [a1, b1]] : [[a0, b0], [a1, b0], [a1, b1], [a0, b1]];
    else if (axis === 1) quad = sign > 0 ? [[a0, b1], [a1, b1], [a1, b0], [a0, b0]] : [[a0, b0], [a1, b0], [a1, b1], [a0, b1]];
    else quad = sign > 0 ? [[a0, b0], [a1, b0], [a1, b1], [a0, b1]] : [[a1, b0], [a0, b0], [a0, b1], [a1, b1]];
    for (const [a, b] of quad) P.push(corner(a, b));
    const nl = [axis === 0 ? sign : 0, axis === 1 ? sign : 0, axis === 2 ? sign : 0];
    const B = this.b[bucket];
    const cs = this.cs,
      sn = this.sn;
    const nx = nl[0] * cs + nl[2] * sn,
      nz = -nl[0] * sn + nl[2] * cs;
    const idx = [0, 1, 2, 0, 2, 3];
    for (const i of idx) {
      const [x, y, z] = P[i];
      B.p.push(this.tx + x * cs + z * sn, this.ty + y, this.tz - x * sn + z * cs);
      B.n.push(nx, nl[1], nz);
      const uv = uvFn ? uvFn(x, y, z) : [x * 0.25 + z * 0.25, y * 0.25];
      B.uv.push(uv[0], uv[1]);
      B.c.push(color[0], color[1], color[2]);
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
    const nf = f.p.length / 3,
      ns = s.p.length / 3;
    const cat = (k, n) => {
      const out = new Float32Array((nf + ns) * n);
      out.set(f[k], 0);
      out.set(s[k], nf * n);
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

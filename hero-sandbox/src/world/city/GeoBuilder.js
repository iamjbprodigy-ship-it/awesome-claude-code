import * as THREE from 'three';

const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m3 = new THREE.Matrix3();

/**
 * Accumulates non-indexed triangles (position/normal/uv/color) for ONE material,
 * so a whole category of static scenery becomes a single draw call.
 */
export class GeoBuilder {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.col = [];
  }

  get triCount() {
    return this.pos.length / 9;
  }

  _vert(x, y, z, nx, ny, nz, u, v, c) {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(c.r, c.g, c.b);
  }

  /**
   * Upward-facing horizontal rectangle (x0<x1, z0<z1) at height y.
   * uvFn(x, z) -> [u, v] (defaults to world-space / tile).
   */
  quadXZ(x0, z0, x1, z1, y, color, uvFn) {
    _c.set(color);
    const f = uvFn ?? ((x, z) => [x / 8, z / 8]);
    const a = f(x0, z0), b = f(x0, z1), c = f(x1, z1), d = f(x1, z0);
    this._vert(x0, y, z0, 0, 1, 0, a[0], a[1], _c);
    this._vert(x0, y, z1, 0, 1, 0, b[0], b[1], _c);
    this._vert(x1, y, z1, 0, 1, 0, c[0], c[1], _c);
    this._vert(x0, y, z0, 0, 1, 0, a[0], a[1], _c);
    this._vert(x1, y, z1, 0, 1, 0, c[0], c[1], _c);
    this._vert(x1, y, z0, 0, 1, 0, d[0], d[1], _c);
  }

  /** Arbitrary quad from 4 corner Vector3-likes (counter-clockwise seen from the normal side). */
  quad(p0, p1, p2, p3, color, uvs = [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    _c.set(color);
    _v.set(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);
    _n.set(p2.x - p0.x, p2.y - p0.y, p2.z - p0.z);
    _v.cross(_n).normalize();
    const nx = _v.x, ny = _v.y, nz = _v.z;
    const P = [p0, p1, p2, p0, p2, p3];
    const U = [uvs[0], uvs[1], uvs[2], uvs[0], uvs[2], uvs[3]];
    for (let i = 0; i < 6; i++) this._vert(P[i].x, P[i].y, P[i].z, nx, ny, nz, U[i][0], U[i][1], _c);
  }

  /** Append any BufferGeometry transformed by matrix, painted a flat color. */
  addGeometry(geo, matrix, color, uvScale = null) {
    const g = geo.index ? geo.toNonIndexed() : geo;
    const p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
    _m3.getNormalMatrix(matrix);
    _c.set(color);
    for (let i = 0; i < p.count; i++) {
      _v.fromBufferAttribute(p, i).applyMatrix4(matrix);
      _n.fromBufferAttribute(n, i).applyMatrix3(_m3).normalize();
      let u = uv ? uv.getX(i) : 0, w = uv ? uv.getY(i) : 0;
      if (uvScale) { u *= uvScale[0]; w *= uvScale[1]; }
      this._vert(_v.x, _v.y, _v.z, _n.x, _n.y, _n.z, u, w, _c);
    }
    if (g !== geo) g.dispose();
  }

  /** Axis-aligned or Y-rotated box given center + full size. */
  box(cx, cy, cz, sx, sy, sz, color, rotY = 0, uvScale = null) {
    const geo = _boxGeo;
    const m = new THREE.Matrix4().compose(
      _v.set(cx, cy, cz).clone(),
      new THREE.Quaternion().setFromAxisAngle(THREE.Object3D.DEFAULT_UP, rotY),
      new THREE.Vector3(sx, sy, sz),
    );
    this.addGeometry(geo, m, color, uvScale);
  }

  /** Box between two points (a beam / cable), with square cross-section `thick`. */
  beam(a, b, thick, color) {
    const d = new THREE.Vector3().subVectors(b, a);
    const len = d.length();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.clone().normalize());
    const m = new THREE.Matrix4().compose(a.clone().addScaledVector(d, 0.5), q, new THREE.Vector3(thick, len, thick));
    this.addGeometry(_boxGeo, m, color);
    return { center: a.clone().addScaledVector(d, 0.5), quaternion: q, length: len };
  }

  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

const _boxGeo = new THREE.BoxGeometry(1, 1, 1);

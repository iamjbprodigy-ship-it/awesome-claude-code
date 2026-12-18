import * as THREE from 'three';

const _m = new THREE.Matrix4();
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();

/**
 * Slot allocator over one InstancedMesh (one draw call per material group).
 * Grows (doubling) up to maxCapacity; freed slots are zero-scaled and reused.
 */
export class InstancePool {
  constructor(scene, geometry, material, capacity, opts = {}) {
    this.scene = scene;
    this.geometry = geometry;
    this.material = material;
    this.maxCapacity = opts.maxCapacity ?? capacity * 8;
    this.castShadow = !!opts.castShadow;
    this.receiveShadow = opts.receiveShadow ?? true;
    this.free = [];
    this.used = 0; // high-water mark
    this.live = 0;
    this._make(capacity);
  }

  _make(capacity) {
    const old = this.mesh;
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = this.castShadow;
    mesh.receiveShadow = this.receiveShadow;
    mesh.count = 0;
    const colors = new Float32Array(capacity * 3).fill(1);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(colors, 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    if (old) {
      mesh.instanceMatrix.array.set(old.instanceMatrix.array);
      mesh.instanceColor.array.set(old.instanceColor.array);
      mesh.count = old.count;
      this.scene.remove(old);
      old.dispose();
    }
    this.capacity = capacity;
    this.mesh = mesh;
    this.scene.add(mesh);
    this.dirty = true;
  }

  alloc() {
    if (this.free.length) {
      this.live++;
      return this.free.pop();
    }
    if (this.used >= this.capacity) {
      if (this.capacity >= this.maxCapacity) return -1;
      this._make(Math.min(this.capacity * 2, this.maxCapacity));
    }
    this.live++;
    const i = this.used++;
    this.mesh.count = this.used;
    return i;
  }

  release(i) {
    if (i < 0) return;
    this.mesh.setMatrixAt(i, _zero);
    this.free.push(i);
    this.live--;
    this.dirty = true;
  }

  setTRS(i, pos, quat, scale) {
    _s.copy(scale);
    _m.compose(_p.set(pos.x, pos.y, pos.z), _q.set(quat.x, quat.y, quat.z, quat.w), _s);
    this.mesh.setMatrixAt(i, _m);
    this.dirty = true;
  }

  setMatrix(i, m) {
    this.mesh.setMatrixAt(i, m);
    this.dirty = true;
  }

  getMatrix(i, out) {
    return this.mesh.getMatrixAt(i, out);
  }

  setColor(i, color) {
    this.mesh.setColorAt(i, color);
    this.colorDirty = true;
  }

  flush() {
    if (this.dirty) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.dirty = false;
    }
    if (this.colorDirty) {
      this.mesh.instanceColor.needsUpdate = true;
      this.colorDirty = false;
    }
  }
}

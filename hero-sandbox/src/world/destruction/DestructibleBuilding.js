import * as THREE from 'three';
import { G, groups } from '../../core/Physics.js';
import { MATERIALS, STYLES, STYLE_COLORS } from './config.js';
import { GeoBuilder } from './GeoBuilder.js';
import { reliefIntact, reliefCell, roofPlant, airconSpots, hash } from './facade.js';

const _c = new THREE.Color();
const SCORCH = new THREE.Color(0.05, 0.045, 0.04);
const ICE = new THREE.Color(0.7, 0.88, 1.15);

/**
 * Greedy 3D box decomposition of a voxel mask (j-major index i + nx*(k + nz*j)).
 * Expands up (j), then along i, then along k, each limited to maxDim cells.
 * Returns flat Int16Array-like array of [i0,j0,k0,i1,j1,k1] (inclusive).
 */
export function greedyBoxes(mask, nx, ny, nz, maxDim = 1e9, maxH = maxDim) {
  const used = new Uint8Array(mask.length);
  const out = [];
  const at = (i, j, k) => i + nx * (k + nz * j);
  const ok = (i, j, k) => mask[at(i, j, k)] && !used[at(i, j, k)];
  for (let j = 0; j < ny; j++)
    for (let k = 0; k < nz; k++)
      for (let i = 0; i < nx; i++) {
        if (!ok(i, j, k)) continue;
        let j1 = j;
        while (j1 + 1 < ny && j1 + 1 - j < maxH && ok(i, j1 + 1, k)) j1++;
        let i1 = i;
        grow: while (i1 + 1 < nx && i1 + 1 - i < maxDim) {
          for (let y = j; y <= j1; y++) if (!ok(i1 + 1, y, k)) break grow;
          i1++;
        }
        let k1 = k;
        growk: while (k1 + 1 < nz && k1 + 1 - k < maxDim) {
          for (let y = j; y <= j1; y++) for (let x = i; x <= i1; x++) if (!ok(x, y, k1 + 1)) break growk;
          k1++;
        }
        for (let y = j; y <= j1; y++) for (let z = k; z <= k1; z++) for (let x = i; x <= i1; x++) used[at(x, y, z)] = 1;
        out.push([i, j, k, i1, j1, k1]);
      }
  return out;
}

/**
 * A building as a 3D grid of ~3.5 m cells. Intact: drawn inside a merged per-style mesh, one cuboid collider.
 * Damaged: own mesh rebuilt from exposed cell faces, colliders = greedy box decomposition of solid cells.
 */
export class DestructibleBuilding {
  constructor(sys, desc, index) {
    this.sys = sys;
    this.desc = desc;
    this.index = index;
    const size = desc.size ?? { x: 16, y: 20, z: 16 };
    this.w = Math.max(size.x, 1);
    this.h = Math.max(size.y, 1);
    this.d = Math.max(size.z, 1);
    const p = desc.position ?? { x: 0, y: 0, z: 0 };
    this.pos = new THREE.Vector3(p.x, p.y ?? 0, p.z);
    this.rotY = desc.rotationY ?? 0;
    this.cs = Math.cos(this.rotY);
    this.sn = Math.sin(this.rotY);
    let style = desc.style;
    if (!STYLES.includes(style)) style = this.h > 45 ? (index % 2 ? 'glass' : 'concrete') : this.h < 14 ? (index % 3 ? 'brick' : 'industrial') : STYLES[index % 3];
    this.style = style;
    this.mat = MATERIALS[style];
    this.color = new THREE.Color(desc.color ?? STYLE_COLORS[style]);
    this.floorH = desc.floorHeight ?? (style === 'industrial' ? 5 : 3.5);

    // grid
    let nx = Math.max(1, Math.round(this.w / 3.5));
    let nz = Math.max(1, Math.round(this.d / 3.5));
    let ny = Math.max(1, Math.round(this.h / this.floorH));
    while (nx * ny * nz > 6000) {
      if (ny > 2 * Math.max(nx, nz)) ny = Math.ceil(ny / 1.5);
      else {
        nx = Math.max(1, Math.ceil(nx / 1.5));
        nz = Math.max(1, Math.ceil(nz / 1.5));
      }
    }
    this.nx = nx;
    this.ny = ny;
    this.nz = nz;
    this.cw = this.w / nx;
    this.ch = this.h / ny;
    this.cd = this.d / nz;
    this.N = nx * ny * nz;
    this.solid = new Uint8Array(this.N).fill(1);
    this.hp = new Float32Array(this.N).fill(this.mat.strength);
    for (let i = 0; i < nx * nz; i++) this.hp[i] *= 1.4; // ground floor: heavier columns
    this.scorch = new Float32Array(this.N);
    this.iceUntil = new Float32Array(this.N);
    this.flags = new Uint8Array(this.N); // 1 = windows broken
    this.alive = this.N;
    this.uOff = (index * 3) % 4 / 4;
    this.vOff = (index * 7) % 4 / 4;

    // world AABB
    const hx = (Math.abs(this.cs) * this.w + Math.abs(this.sn) * this.d) / 2;
    const hz = (Math.abs(this.sn) * this.w + Math.abs(this.cs) * this.d) / 2;
    this.aabb = new THREE.Box3(new THREE.Vector3(this.pos.x - hx, this.pos.y, this.pos.z - hz), new THREE.Vector3(this.pos.x + hx, this.pos.y + this.h, this.pos.z + hz));
    this.center = new THREE.Vector3(this.pos.x, this.pos.y + this.h / 2, this.pos.z);

    this.state = 'intact';
    this.mesh = null;
    this.colliders = [];
    this.meshDirty = false;
    this.collidersDirty = false;
    this.integrityDirty = false;
    this.lastRebuild = -1;
    this.lastIntegrity = -1;
    this.counted = false;
    this.userData = { type: 'building', building: desc, destructible: this };
    this._createBody();
  }

  idx(i, j, k) {
    return i + this.nx * (k + this.nz * j);
  }
  /** world -> local (building frame, origin at ground centre). */
  toLocal(p, out) {
    const dx = p.x - this.pos.x,
      dz = p.z - this.pos.z;
    return out.set(this.cs * dx - this.sn * dz, p.y - this.pos.y, this.sn * dx + this.cs * dz);
  }
  toWorld(x, y, z, out) {
    return out.set(this.pos.x + x * this.cs + z * this.sn, this.pos.y + y, this.pos.z - x * this.sn + z * this.cs);
  }
  dirToWorld(x, y, z, out) {
    return out.set(x * this.cs + z * this.sn, y, -x * this.sn + z * this.cs);
  }
  cellCenterLocal(c, out) {
    const i = c % this.nx,
      k = Math.floor(c / this.nx) % this.nz,
      j = Math.floor(c / (this.nx * this.nz));
    return out.set(-this.w / 2 + (i + 0.5) * this.cw, (j + 0.5) * this.ch, -this.d / 2 + (k + 0.5) * this.cd);
  }
  cellIJK(c) {
    return [c % this.nx, Math.floor(c / (this.nx * this.nz)), Math.floor(c / this.nx) % this.nz];
  }
  isExterior(c) {
    const [i, , k] = this.cellIJK(c);
    return i === 0 || k === 0 || i === this.nx - 1 || k === this.nz - 1;
  }
  get quat() {
    return { x: 0, y: Math.sin(this.rotY / 2), z: 0, w: Math.cos(this.rotY / 2) };
  }

  // ---------------------------------------------------------------- physics

  _createBody() {
    const { R, physics } = this.sys.game;
    this.body = physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(this.pos.x, this.pos.y, this.pos.z).setRotation(this.quat));
    this._addCollider(this.w, this.h, this.d, 0, this.h / 2, 0);
  }

  _addCollider(sx, sy, sz, x, y, z) {
    const { R, physics } = this.sys.game;
    const col = physics.world.createCollider(
      R.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2).setTranslation(x, y, z).setFriction(this.mat.friction).setCollisionGroups(groups(G.STATIC)),
      this.body,
    );
    physics.byHandle.set(col.handle, this.userData);
    this.colliders.push(col);
  }

  rebuildColliders() {
    const { physics } = this.sys.game;
    for (const c of this.colliders) {
      physics.byHandle.delete(c.handle);
      physics.world.removeCollider(c, false);
    }
    this.colliders = [];
    this.collidersDirty = false;
    if (this.alive === 0) return;
    for (const [i0, j0, k0, i1, j1, k1] of greedyBoxes(this.solid, this.nx, this.ny, this.nz)) {
      const sx = (i1 - i0 + 1) * this.cw,
        sy = (j1 - j0 + 1) * this.ch,
        sz = (k1 - k0 + 1) * this.cd;
      this._addCollider(sx, sy, sz, -this.w / 2 + i0 * this.cw + sx / 2, j0 * this.ch + sy / 2, -this.d / 2 + k0 * this.cd + sz / 2);
    }
    // wake bodies resting on this building so they fall into the new holes
    const a = this.aabb;
    for (const e of physics.tracked) {
      const t = e.body.translation();
      if (t.x > a.min.x - 2 && t.x < a.max.x + 2 && t.z > a.min.z - 2 && t.z < a.max.z + 2 && t.y < a.max.y + 3) e.body.wakeUp();
    }
  }

  dispose() {
    const { physics } = this.sys.game;
    for (const c of this.colliders) physics.byHandle.delete(c.handle);
    physics.world.removeRigidBody(this.body);
    this.colliders = [];
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
  }

  // ---------------------------------------------------------------- render

  roofColor(out) {
    return out.copy(this.color).lerp(_c.setRGB(0.45, 0.45, 0.45), 0.6).multiplyScalar(0.75);
  }

  facadeUV(axis) {
    const w = this.w,
      d = this.d,
      tu = axis === 0 ? 4 * this.cd : 4 * this.cw,
      tv = 4 * this.ch,
      uo = this.uOff,
      vo = this.vOff;
    if (axis === 0) return (x, y, z) => [(z + d / 2) / tu + uo, y / tv + vo];
    return (x, y, z) => [(x + w / 2) / tu + uo, y / tv + vo];
  }

  /** Write the intact box (4 facades + roof) in world space. */
  writeIntact(gb) {
    gb.setFrame(this.pos.x, this.pos.y, this.pos.z, this.rotY);
    const col = [this.color.r, this.color.g, this.color.b];
    const roof = this.roofColor(new THREE.Color());
    const rc = [roof.r, roof.g, roof.b];
    const uvx = this.facadeUV(0),
      uvz = this.facadeUV(2);
    gb.box([-this.w / 2, 0, -this.d / 2], [this.w / 2, this.h, this.d / 2], (axis, sign) => {
      if (axis === 1) return sign > 0 ? { bucket: 1, color: rc } : null;
      return { bucket: 0, color: col, uv: axis === 0 ? uvx : uvz };
    });
    reliefIntact(gb, this, col);
  }

  /** Instanced air-conditioners: allocate once, drop each one with its cell. */
  syncAircons() {
    const pool = this.sys.acPool;
    if (!pool) return;
    if (!this.aircons) {
      this.aircons = airconSpots(this);
      const q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
      for (const a of this.aircons) {
        a.slot = this.solid[a.cell] ? pool.alloc() : -1;
        if (a.slot < 0) continue;
        this.toWorld(a.x, a.y, a.z, p);
        q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.rotY + a.rot);
        pool.setTRS(a.slot, p, q, s.setScalar(a.s));
      }
    }
    for (const a of this.aircons) {
      if (a.slot < 0 || this.solid[a.cell]) continue;
      pool.release(a.slot);
      a.slot = -1;
    }
    pool.flush();
  }

  cellFacadeColor(c, now, out) {
    out.copy(this.color);
    if (this.flags[c] & 1) out.multiplyScalar(0.55);
    if (this.scorch[c] > 0) out.lerp(SCORCH, Math.min(this.scorch[c], 1) * 0.9);
    if (this.iceUntil[c] > now) out.lerp(ICE, 0.55);
    return out;
  }

  /** Rebuild this building's own mesh from its solid cells. */
  rebuildMesh(now) {
    this.meshDirty = false;
    this.lastRebuild = now;
    const gb = new GeoBuilder();
    gb.setFrame(this.pos.x, this.pos.y, this.pos.z, this.rotY);
    const { nx, ny, nz, cw, ch, cd, solid } = this;
    const x0 = -this.w / 2,
      z0 = -this.d / 2;
    const uvx = this.facadeUV(0),
      uvz = this.facadeUV(2);
    const roof = this.roofColor(new THREE.Color());
    const fc = new THREE.Color();
    const ic = new THREE.Color();
    const structUV = (axis) => (axis === 0 ? (x, y, z) => [z * 0.25, y * 0.25] : axis === 1 ? (x, y, z) => [x * 0.25, z * 0.25] : (x, y, z) => [x * 0.25, y * 0.25]);
    const suv = [structUV(0), structUV(1), structUV(2)];
    const D = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    for (let j = 0; j < ny; j++)
      for (let k = 0; k < nz; k++)
        for (let i = 0; i < nx; i++) {
          const c = i + nx * (k + nz * j);
          if (!solid[c]) continue;
          const mn = [x0 + i * cw, j * ch, z0 + k * cd];
          const mx = [mn[0] + cw, mn[1] + ch, mn[2] + cd];
          let facadeDone = false;
          let interiorDone = false;
          if (j === ny - 1) roofPlant(gb, this, i, k);
          for (let f = 0; f < 6; f++) {
            const [dx, dy, dz] = D[f];
            const ni = i + dx,
              nj = j + dy,
              nk = k + dz;
            const axis = dx ? 0 : dy ? 1 : 2;
            const sign = dx + dy + dz;
            const w = sign > 0 ? mx[axis] : mn[axis];
            const [ta, tb] = axis === 0 ? [2, 1] : axis === 1 ? [0, 2] : [0, 1];
            if (nj < 0) continue; // ground
            if (nj >= ny) {
              gb.face(1, axis, sign, w, mn[ta], mx[ta], mn[tb], mx[tb], this._tint(roof, c, now, ic), suv[1]);
              continue;
            }
            const outside = ni < 0 || ni >= nx || nk < 0 || nk >= nz;
            if (outside) {
              if (!facadeDone) {
                this.cellFacadeColor(c, now, fc);
                facadeDone = true;
              }
              const rgb = [fc.r, fc.g, fc.b];
              const uv = axis === 0 ? uvx : uvz;
              gb.face(0, axis, sign, w, mn[ta], mx[ta], mn[tb], mx[tb], rgb, uv);
              reliefCell(gb, this, (axis === 0 ? 0 : 2) + (sign > 0 ? 0 : 1), i, j, k, rgb, uv);
              continue;
            }
            if (solid[ni + nx * (nk + nz * nj)]) continue;
            if (!interiorDone) {
              const v = 0.42 + hash(c * 31 + this.index) * 0.22;
              ic.setRGB(v, v * 0.98, v * 0.95).lerp(this.color, 0.2);
              this._tint(ic, c, now, ic);
              interiorDone = true;
            }
            gb.face(1, axis, sign, w, mn[ta], mx[ta], mn[tb], mx[tb], [ic.r, ic.g, ic.b], suv[axis]);
          }
        }
    if (!this.mesh) {
      this.mesh = new THREE.Mesh(new THREE.BufferGeometry(), [this.sys.facadeMats[this.style], this.sys.structMat]);
      this.mesh.castShadow = this.sys.budget.shadows;
      this.mesh.receiveShadow = true;
      this.sys.group.add(this.mesh);
    } else {
      this.mesh.geometry.dispose();
      this.mesh.geometry = new THREE.BufferGeometry();
    }
    gb.build(this.mesh.geometry);
    this.mesh.visible = this.alive > 0;
    this.syncAircons();
  }

  _tint(base, c, now, out) {
    out.copy(base);
    if (this.scorch[c] > 0) out.lerp(SCORCH, Math.min(this.scorch[c], 1) * 0.85);
    if (this.iceUntil[c] > now) out.lerp(ICE, 0.5);
    return [out.r, out.g, out.b];
  }

  // ---------------------------------------------------------------- damage

  /**
   * Apply sphere damage in this building's local grid.
   * Returns { destroyed: cell[], cracked: cell[] (windows newly broken), changed: bool }.
   */
  applyDamage(info, kind, now, localC) {
    const { nx, ny, nz, cw, ch, cd } = this;
    const x0 = -this.w / 2,
      z0 = -this.d / 2;
    const R = Math.max(info.radius * kind.radius, 0.75);
    const Rt = R * (kind.scorch || kind.ice ? 1.5 : 1.25); // tint / window-shatter reach
    const lx = localC.x,
      ly = localC.y,
      lz = localC.z;
    const i0 = Math.max(0, Math.floor((lx - Rt - x0) / cw)),
      i1 = Math.min(nx - 1, Math.floor((lx + Rt - x0) / cw));
    const j0 = Math.max(0, Math.floor((ly - Rt) / ch)),
      j1 = Math.min(ny - 1, Math.floor((ly + Rt) / ch));
    const k0 = Math.max(0, Math.floor((lz - Rt - z0) / cd)),
      k1 = Math.min(nz - 1, Math.floor((lz + Rt - z0) / cd));
    const destroyed = [];
    const cracked = [];
    let changed = false;
    const power = info.power * kind.mult;
    const strength = this.mat.strength;
    for (let j = j0; j <= j1; j++)
      for (let k = k0; k <= k1; k++)
        for (let i = i0; i <= i1; i++) {
          const c = i + nx * (k + nz * j);
          if (!this.solid[c]) continue;
          // distance from impact to the cell's box
          const ax = x0 + i * cw,
            az = z0 + k * cd,
            ay = j * ch;
          const ddx = Math.max(ax - lx, 0, lx - ax - cw),
            ddy = Math.max(ay - ly, 0, ly - ay - ch),
            ddz = Math.max(az - lz, 0, lz - az - cd);
          const dist = Math.hypot(ddx, ddy, ddz);
          if (dist > Rt) continue;
          const fall = Math.max(0, 1 - dist / R);
          const p = power * fall * (this.iceUntil[c] > now ? 2.2 : 1);
          if (kind.scorch && dist < Rt) {
            const s = kind.scorch * Math.min(1, (info.power / strength) * 0.6) * (1 - dist / Rt);
            if (s > 0.02) {
              this.scorch[c] = Math.min(1, this.scorch[c] + s);
              changed = true;
            }
          }
          if (kind.ice && dist < Rt) {
            this.iceUntil[c] = now + 12;
            changed = true;
          }
          // windows shatter well below structural failure
          const shatterP = info.power * Math.max(kind.mult, kind.ice ? 1 : 0) * (1 - dist / Rt);
          if (!(this.flags[c] & 1) && shatterP > strength * 0.12 && this.isExterior(c) && (kind.mult >= 0.9 || kind.ice)) {
            this.flags[c] |= 1;
            cracked.push(c);
            changed = true;
          }
          if (p <= 0) continue;
          this.hp[c] -= p;
          if (this.hp[c] <= 0) {
            this.solid[c] = 0;
            this.alive--;
            destroyed.push(c);
            changed = true;
          }
        }
    if (changed) this.meshDirty = true;
    if (destroyed.length) {
      this.collidersDirty = true;
      this.integrityDirty = true;
    }
    return { destroyed, cracked, changed };
  }

  /** Remove cells (collapse). */
  removeCells(list) {
    for (const c of list) {
      if (!this.solid[c]) continue;
      this.solid[c] = 0;
      this.alive--;
    }
    this.meshDirty = this.collidersDirty = true;
  }

  // ---------------------------------------------------------------- structure

  /**
   * Structural check. Returns null or { falling: cell[], crushed: cell[], level, tilt: {x,z} local unit|null }.
   *  - cells not connected to the ground fall
   *  - lowest floor whose remaining support can't carry the load above (or whose load centre of mass
   *    lies outside the support footprint) fails: everything above falls, that floor is crushed.
   */
  checkIntegrity() {
    const { nx, ny, nz, solid } = this;
    const F = nx * nz;
    const conn = new Uint8Array(this.N);
    const q = new Int32Array(this.N);
    let qh = 0,
      qt = 0;
    for (let c = 0; c < F; c++)
      if (solid[c]) {
        conn[c] = 1;
        q[qt++] = c;
      }
    while (qh < qt) {
      const c = q[qh++];
      const i = c % nx,
        k = Math.floor(c / nx) % nz,
        j = Math.floor(c / F);
      const push = (n) => {
        if (solid[n] && !conn[n]) {
          conn[n] = 1;
          q[qt++] = n;
        }
      };
      if (i > 0) push(c - 1);
      if (i < nx - 1) push(c + 1);
      if (k > 0) push(c - nx);
      if (k < nz - 1) push(c + nx);
      if (j > 0) push(c - F);
      if (j < ny - 1) push(c + F);
    }
    const falling = [];
    for (let c = 0; c < this.N; c++) if (solid[c] && !conn[c]) falling.push(c);

    // per-level stats over connected cells
    const cnt = new Int32Array(ny),
      si = new Float64Array(ny),
      sk = new Float64Array(ny),
      mnI = new Int32Array(ny).fill(1e9),
      mxI = new Int32Array(ny).fill(-1),
      mnK = new Int32Array(ny).fill(1e9),
      mxK = new Int32Array(ny).fill(-1);
    for (let c = 0; c < this.N; c++) {
      if (!conn[c]) continue;
      const i = c % nx,
        k = Math.floor(c / nx) % nz,
        j = Math.floor(c / F);
      cnt[j]++;
      si[j] += i;
      sk[j] += k;
      if (i < mnI[j]) mnI[j] = i;
      if (i > mxI[j]) mxI[j] = i;
      if (k < mnK[j]) mnK[j] = k;
      if (k > mxK[j]) mxK[j] = k;
    }
    let load = 0,
      li = 0,
      lk = 0;
    const loadA = new Float64Array(ny),
      liA = new Float64Array(ny),
      lkA = new Float64Array(ny);
    for (let j = ny - 1; j >= 0; j--) {
      loadA[j] = load;
      liA[j] = li;
      lkA[j] = lk;
      load += cnt[j];
      li += si[j];
      lk += sk[j];
    }
    let fail = -1,
      tilt = null;
    for (let j = 0; j < ny - 1; j++) {
      const L = loadA[j];
      if (L <= 0) break;
      const s = cnt[j];
      const levelsAbove = ny - 1 - j;
      const rel = L / (F * levelsAbove);
      const need = this.mat.minSupport * rel * Math.min(1, 0.3 + levelsAbove / 8);
      if (s === 0 || s / F < need) {
        fail = j;
        break;
      }
      // centre of mass of the load vs support footprint (cantilever / topple)
      if (L >= F * 0.5) {
        const ci = liA[j] / L,
          ck = lkA[j] / L;
        const ox = ci < mnI[j] - 0.4 ? ci - (mnI[j] - 0.5) : ci > mxI[j] + 0.4 ? ci - (mxI[j] + 0.5) : 0;
        const oz = ck < mnK[j] - 0.4 ? ck - (mnK[j] - 0.5) : ck > mxK[j] + 0.4 ? ck - (mxK[j] + 0.5) : 0;
        if (ox || oz) {
          fail = j;
          const l = Math.hypot(ox, oz);
          tilt = { x: ox / l, z: oz / l };
          break;
        }
      }
    }
    if (fail < 0 && !falling.length) return null;
    const crushed = [];
    if (fail >= 0) {
      for (let c = 0; c < this.N; c++) {
        if (!conn[c]) continue;
        const j = Math.floor(c / F);
        if (j > fail) falling.push(c);
        else if (j === fail) crushed.push(c);
      }
      if (!tilt) {
        // tilt toward the weakest side of the failed floor
        const ci = cnt[fail] ? si[fail] / cnt[fail] : (nx - 1) / 2,
          ck = cnt[fail] ? sk[fail] / cnt[fail] : (nz - 1) / 2;
        const ox = (nx - 1) / 2 - ci,
          oz = (nz - 1) / 2 - ck;
        const l = Math.hypot(ox, oz);
        if (l > 0.3) tilt = { x: ox / l, z: oz / l, weak: true };
      }
    }
    return { falling, crushed, level: fail, tilt };
  }
}

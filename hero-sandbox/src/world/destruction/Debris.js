import * as THREE from 'three';
import { G, groups } from '../../core/Physics.js';
import { InstancePool } from './InstancePool.js';
import { GeoBuilder } from './GeoBuilder.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _c = new THREE.Color();
const GREY = new THREE.Color(0.55, 0.54, 0.5);

/**
 * Dynamic debris: small chunks (instanced boxes, one draw call) and big collapse chunks
 * (own facade-textured mesh, can split further). Enforces the per-quality body budget and
 * freezes settled / old / far debris into static rubble instances (no physics, one draw call).
 */
export class DebrisSystem {
  constructor(sys) {
    this.sys = sys;
    this.game = sys.game;
    const budget = sys.budget;
    this.cap = budget.debris;
    this.bigCap = budget.bigChunks;
    this.live = [];
    this.bigCount = 0;
    this.mat = new THREE.MeshStandardMaterial({ map: sys.concreteTex, roughness: 0.95, metalness: 0.02 });
    const geo = new THREE.BoxGeometry(1, 1, 1);
    this.pool = new InstancePool(this.game.scene, geo, this.mat, Math.min(64, this.cap), { maxCapacity: this.cap + 8, castShadow: budget.shadows });
    this.rubbleCap = budget.rubble;
    this.rubble = new InstancePool(this.game.scene, geo, this.mat, 256, { maxCapacity: this.rubbleCap, castShadow: false });
    this.rubbleCursor = 0;
    this.rubbleCount = 0;
  }

  get count() {
    return this.live.length;
  }

  // ------------------------------------------------------------------ budget

  /** Make room for n more bodies (big = collapse chunk). Returns how many may be spawned. */
  ensure(n, big = false) {
    let needTotal = n - (this.cap - this.live.length);
    let needBig = big ? n - (this.bigCap - this.bigCount) : 0;
    if (needTotal <= 0 && needBig <= 0) return n;
    // victims: sleeping first, then oldest; never grabbed / in-flight thrown / brand new
    const now = this.game.time;
    const score = (d) => (d.entry.body.isSleeping() ? 1e6 : 0) + (now - d.born);
    const cands = this.live.filter((d) => !d.grabbed && !d.keep && !(d.projectile && d.projectile.until > now) && (now - d.born > 0.4 || (big && !d.big)));
    cands.sort((a, b) => score(b) - score(a));
    for (const d of cands) {
      if (needTotal <= 0 && needBig <= 0) break;
      if (needTotal <= 0 && !d.big) continue;
      const wasBig = d.big;
      this.retire(d);
      needTotal--;
      if (wasBig) needBig--;
    }
    let room = this.cap - this.live.length;
    if (big) room = Math.min(room, this.bigCap - this.bigCount);
    return Math.max(0, Math.min(n, room));
  }

  /** Freeze into rubble if resting near something, otherwise remove. */
  retire(d) {
    if (d.removed) return;
    const lv = d.entry.body.linvel();
    if (Math.hypot(lv.x, lv.y, lv.z) < 3) this.freeze(d);
    else this.remove(d);
  }

  // ------------------------------------------------------------------ spawning

  _body(pos, quat, half, opts) {
    const { R, physics } = this.game;
    const desc = R.RigidBodyDesc.dynamic()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
      .setLinearDamping(0.02)
      .setAngularDamping(opts.angularDamping ?? 0.15)
      .setCcdEnabled(!!opts.ccd);
    if (opts.vel) desc.setLinvel(opts.vel.x, opts.vel.y, opts.vel.z);
    if (opts.angvel) desc.setAngvel(opts.angvel);
    const body = physics.world.createRigidBody(desc);
    const collider = physics.world.createCollider(
      R.ColliderDesc.cuboid(half.x, half.y, half.z)
        .setDensity(opts.density)
        .setFriction(opts.friction ?? 0.8)
        .setRestitution(opts.restitution ?? 0.05)
        .setCollisionGroups(groups(G.DEBRIS)),
      body,
    );
    return { body, collider };
  }

  _register(d, body, collider, onSync, mesh) {
    const physics = this.game.physics;
    const userData = { type: 'debris', debris: d };
    const entry = { body, collider, mesh, onSync, userData };
    userData.entry = entry;
    physics.tracked.add(entry);
    physics.byHandle.set(collider.handle, userData);
    d.entry = entry;
    d.mass = body.mass();
    d.born = this.game.time;
    d.lastV = new THREE.Vector3();
    d.lastSpeed = 0;
    this.live.push(d);
    return d;
  }

  /**
   * Small chunk. size = full extents Vector3; mat = MATERIALS entry; color = THREE.Color.
   */
  spawnSmall(pos, quat, size, opts = {}) {
    const idx = this.pool.alloc();
    if (idx < 0) return null;
    const mat = opts.material;
    const d = { kind: 'debris', big: false, size: size.clone(), halfMax: Math.max(size.x, size.y, size.z) / 2, material: mat, color: (opts.color ?? _c.set(0x999999)).clone(), gen: opts.gen ?? 1, idx };
    const { body, collider } = this._body(pos, quat, _v.copy(size).multiplyScalar(0.5), { ...opts, density: mat?.density ?? 2400, friction: mat?.friction, restitution: mat?.restitution });
    this.pool.setColor(idx, d.color);
    this.pool.setTRS(idx, pos, quat, size);
    const pool = this.pool;
    const scale = d.size;
    this._register(d, body, collider, (t, r) => pool.setTRS(idx, t, r, scale), null);
    if (opts.vel) {
      d.lastV.copy(opts.vel);
      d.lastSpeed = opts.vel.length();
    }
    return d;
  }

  /**
   * Big collapse chunk: a block of building cells [i0,j0,k0,i1,j1,k1] with its own facade mesh.
   */
  spawnBig(b, box, pos, quat, opts = {}) {
    const [i0, j0, k0, i1, j1, k1] = box;
    const sx = (i1 - i0 + 1) * b.cw,
      sy = (j1 - j0 + 1) * b.ch,
      sz = (k1 - k0 + 1) * b.cd;
    const size = new THREE.Vector3(sx, sy, sz);
    // building-local centre of this block, for facade UV continuity
    const ox = -b.w / 2 + i0 * b.cw + sx / 2,
      oy = j0 * b.ch + sy / 2,
      oz = -b.d / 2 + k0 * b.cd + sz / 2;
    const gb = new GeoBuilder();
    const fc = b.cellFacadeColor(b.idx(i0, j0, k0), this.game.time, new THREE.Color());
    const facade = [fc.r, fc.g, fc.b];
    const roof = b.roofColor(new THREE.Color());
    const v = 0.45 + Math.random() * 0.15;
    const inner = [v, v * 0.98, v * 0.95];
    const uvx = b.facadeUV(0),
      uvz = b.facadeUV(2);
    const ext = {
      '0-1': i0 === 0,
      '01': i1 === b.nx - 1,
      '2-1': k0 === 0,
      '21': k1 === b.nz - 1,
    };
    gb.box([-sx / 2, -sy / 2, -sz / 2], [sx / 2, sy / 2, sz / 2], (axis, sign) => {
      if (axis === 1) return { bucket: 1, color: sign > 0 && j1 === b.ny - 1 ? [roof.r, roof.g, roof.b] : inner, uv: (x, y, z) => [x * 0.25, z * 0.25] };
      if (ext[`${axis}${sign}`]) {
        const f = axis === 0 ? uvx : uvz;
        return { bucket: 0, color: facade, uv: (x, y, z) => f(x + ox, y + oy, z + oz) };
      }
      return { bucket: 1, color: inner, uv: axis === 0 ? (x, y, z) => [z * 0.25, y * 0.25] : (x, y, z) => [x * 0.25, y * 0.25] };
    });
    const mesh = new THREE.Mesh(gb.build(), [this.sys.facadeMats[b.style], this.sys.structMat]);
    mesh.castShadow = this.sys.budget.shadows;
    mesh.receiveShadow = true;
    mesh.position.copy(pos);
    mesh.quaternion.copy(quat);
    this.sys.group.add(mesh);
    const d = {
      kind: 'chunk',
      big: true,
      building: b,
      box: box.slice(),
      size,
      halfMax: Math.max(sx, sy, sz) / 2,
      material: b.mat,
      color: b.color.clone(),
      gen: opts.gen ?? 1,
      mesh,
    };
    const half = _v.set(sx, sy, sz).multiplyScalar(0.49);
    const { body, collider } = this._body(pos, quat, half, { ...opts, density: b.mat.bulk, friction: 0.85, restitution: 0.02, angularDamping: 0.3 });
    this._register(d, body, collider, null, mesh);
    if (opts.vel) {
      d.lastV.copy(opts.vel);
      d.lastSpeed = opts.vel.length();
    }
    this.bigCount++;
    return d;
  }

  // ------------------------------------------------------------------ removal / rubble

  remove(d) {
    if (d.removed) return;
    d.removed = true;
    this.game.physics.remove(d.entry);
    if (d.big) {
      this.bigCount--;
      d.mesh.removeFromParent();
      d.mesh.geometry.dispose();
    } else this.pool.release(d.idx);
    const i = this.live.indexOf(d);
    if (i >= 0) {
      this.live[i] = this.live[this.live.length - 1];
      this.live.pop();
    }
  }

  /** Static rubble instance (ring buffer, oldest overwritten). */
  addRubble(pos, quat, size, color) {
    let idx;
    if (this.rubbleCount < this.rubbleCap) {
      idx = this.rubble.alloc();
      if (idx < 0) return;
      this.rubbleCount++;
    } else {
      idx = this.rubbleCursor;
      this.rubbleCursor = (this.rubbleCursor + 1) % this.rubbleCap;
    }
    this.rubble.setTRS(idx, pos, quat, size);
    this.rubble.setColor(idx, color);
  }

  /** Pile of rubble boxes over a footprint (centre at ground-ish height y). */
  rubblePile(center, halfW, halfD, volume, color, n) {
    const count = n ?? Math.max(3, Math.min(14, Math.round(volume / 6)));
    for (let i = 0; i < count; i++) {
      const s = 0.6 + Math.random() * Math.min(2.2, 0.4 + Math.cbrt(volume) * 0.25);
      _v.set(center.x + (Math.random() * 2 - 1) * halfW, center.y + s * 0.25 * Math.random(), center.z + (Math.random() * 2 - 1) * halfD);
      _q.setFromEuler(_e.set(Math.random() * 0.8, Math.random() * Math.PI, Math.random() * 0.8));
      _c.copy(color).multiplyScalar(0.75 + Math.random() * 0.35);
      this.addRubble(_v, _q, _v2.set(s, s * (0.35 + Math.random() * 0.4), s * (0.6 + Math.random() * 0.5)), _c);
    }
  }

  freeze(d) {
    if (d.removed) return;
    const t = d.entry.body.translation();
    const r = d.entry.body.rotation();
    if (d.big) {
      // collapse block settles into a pile of rubble where it lies
      const vol = d.size.x * d.size.y * d.size.z;
      _c.copy(d.color).lerp(GREY, 0.5);
      const ground = Math.max(t.y - d.size.y * 0.35, t.y - 3);
      this.rubblePile(_v.set(t.x, ground, t.z), d.size.x * 0.45, d.size.z * 0.45, vol, _c);
    } else {
      this.addRubble(t, r, d.size, d.color);
    }
    this.remove(d);
  }

  // ------------------------------------------------------------------ update

  update(dt) {
    const now = this.game.time;
    const maxAge = this.sys.budget.maxAge;
    const cam = this.game.camera.position;
    for (let i = this.live.length - 1; i >= 0; i--) {
      const d = this.live[i];
      if (!d || d.removed || d.grabbed) continue;
      if (d.entry.fellOut) {
        this.remove(d);
        continue;
      }
      const age = now - d.born;
      if (age < 1) continue;
      const body = d.entry.body;
      if (body.isSleeping()) {
        if (age > 1.5) this.freeze(d);
        continue;
      }
      if (age > maxAge * (d.big ? 1.5 : 1)) {
        if (d.big) this.sys.breakChunk(d, null, true);
        else this.retire(d);
        continue;
      }
      if ((i & 7) === (this.sys.frame & 7)) {
        const t = body.translation();
        const dx = t.x - cam.x,
          dz = t.z - cam.z;
        if (dx * dx + dz * dz > 220 * 220 && age > 3) this.retire(d);
        else if (!d.big && age > 3 && d.lastSpeed < 0.25) this.freeze(d);
      }
    }
    this.pool.flush();
    this.rubble.flush();
  }

  flush() {
    this.pool.flush();
    this.rubble.flush();
  }
}


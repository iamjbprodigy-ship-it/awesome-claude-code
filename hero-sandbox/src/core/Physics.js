import * as THREE from 'three';

/** Collision groups. Rapier packs (membership << 16) | filter. */
export const G = {
  STATIC: 1 << 0, // ground, intact buildings
  DEBRIS: 1 << 1, // building chunks, rubble
  PROP: 1 << 2, // cars, lampposts, crates (grabbable)
  HERO: 1 << 3,
  NPC: 1 << 4,
  SENSOR: 1 << 5,
};
export const ALL = 0xffff;
export function groups(membership, filter = ALL) {
  return ((membership & 0xffff) << 16) | (filter & 0xffff);
}

export const GRAVITY = -9.81; // real-world gravity; heroes apply their own gravityScale

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();

/**
 * Thin wrapper around a Rapier world.
 * - Tracks dynamic bodies with attached meshes (or InstancedMesh slots) and syncs transforms.
 * - Variable timestep with substeps, so world time-scale (slow-mo) works for speedsters.
 */
export class Physics {
  constructor(R, game) {
    this.R = R;
    this.game = game;
    this.world = new R.World({ x: 0, y: GRAVITY, z: 0 });
    this.events = new R.EventQueue(true);
    /** @type {Set<{body:any, mesh?:THREE.Object3D, onSync?:Function, userData?:any}>} */
    this.tracked = new Set();
    this.byHandle = new Map(); // collider handle -> userData owner (entity info)
    this.maxSubstep = 1 / 60;
  }

  // ---------- creation helpers ----------

  /** Fixed (static) cuboid. size = full extents. */
  addStaticBox(pos, size, opts = {}) {
    const R = this.R;
    const body = this.world.createRigidBody(
      R.RigidBodyDesc.fixed().setTranslation(pos.x, pos.y, pos.z).setRotation(opts.rotation ?? { x: 0, y: 0, z: 0, w: 1 }),
    );
    const col = this.world.createCollider(
      R.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2)
        .setFriction(opts.friction ?? 0.8)
        .setCollisionGroups(groups(opts.group ?? G.STATIC)),
      body,
    );
    if (opts.userData) this.byHandle.set(col.handle, opts.userData);
    return { body, collider: col };
  }

  /**
   * Dynamic body attached to a mesh. shape: {type:'box', size}|{type:'ball', radius}|{type:'capsule', halfHeight, radius}
   * Mass derives from density (kg/m^3). Concrete ~2400, steel ~7800, car ~ (1500kg / volume).
   */
  addDynamic(mesh, shape, opts = {}) {
    const R = this.R;
    const p = opts.position ?? mesh.position;
    const q = opts.quaternion ?? mesh.quaternion;
    const desc = R.RigidBodyDesc.dynamic()
      .setTranslation(p.x, p.y, p.z)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
      .setLinearDamping(opts.linearDamping ?? 0.05)
      .setAngularDamping(opts.angularDamping ?? 0.2)
      .setCcdEnabled(!!opts.ccd);
    if (opts.velocity) desc.setLinvel(opts.velocity.x, opts.velocity.y, opts.velocity.z);
    if (opts.angvel) desc.setAngvel(opts.angvel);
    const body = this.world.createRigidBody(desc);
    let cd;
    if (shape.type === 'ball') cd = R.ColliderDesc.ball(shape.radius);
    else if (shape.type === 'capsule') cd = R.ColliderDesc.capsule(shape.halfHeight, shape.radius);
    else cd = R.ColliderDesc.cuboid(shape.size.x / 2, shape.size.y / 2, shape.size.z / 2);
    cd.setDensity(opts.density ?? 1000)
      .setFriction(opts.friction ?? 0.7)
      .setRestitution(opts.restitution ?? 0.1)
      .setCollisionGroups(groups(opts.group ?? G.DEBRIS));
    if (opts.contactEvents) cd.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS | R.ActiveEvents.CONTACT_FORCE_EVENTS);
    const collider = this.world.createCollider(cd, body);
    const entry = { body, collider, mesh, onSync: opts.onSync, userData: opts.userData ?? {} };
    this.tracked.add(entry);
    this.byHandle.set(collider.handle, entry.userData);
    entry.userData.entry = entry;
    return entry;
  }

  remove(entry) {
    if (!entry || !this.tracked.has(entry)) return;
    this.tracked.delete(entry);
    this.byHandle.delete(entry.collider.handle);
    this.removeBody(entry.body);
  }

  /**
   * Bodies are disabled now and freed just before the next world step, so code that still holds a
   * reference this frame (a loop over dynamicsInRadius, a thrown-object tracker) can read it safely.
   * Reading a freed Rapier body panics inside WASM and breaks the whole physics world.
   */
  removeBody(body) {
    if (!body || body.__removing || !body.isValid()) return;
    body.__removing = true;
    for (let i = 0; i < body.numColliders(); i++) this.byHandle.delete(body.collider(i).handle);
    body.setEnabled(false);
    (this._doomed ??= []).push(body);
  }

  _flushRemovals() {
    if (!this._doomed?.length) return;
    for (const b of this._doomed) if (b.isValid()) this.world.removeRigidBody(b);
    this._doomed.length = 0;
  }

  // ---------- queries ----------

  /** Raycast. Returns {point, normal, distance, collider, userData} or null. */
  raycast(origin, dir, maxDist, filterGroups = ALL, excludeBody = null) {
    const R = this.R;
    const ray = new R.Ray(origin, dir);
    const hit = this.world.castRayAndGetNormal(
      ray,
      maxDist,
      true,
      undefined,
      groups(ALL, filterGroups),
      undefined,
      excludeBody ?? undefined,
    );
    if (!hit) return null;
    const t = hit.timeOfImpact ?? hit.toi;
    return {
      point: new THREE.Vector3(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t),
      normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
      distance: t,
      collider: hit.collider,
      userData: this.byHandle.get(hit.collider.handle),
    };
  }

  /** All tracked dynamic entries whose body is within radius of center. */
  dynamicsInRadius(center, radius) {
    const out = [];
    const r2 = radius * radius;
    for (const e of this.tracked) {
      const t = e.body.translation();
      const dx = t.x - center.x,
        dy = t.y - center.y,
        dz = t.z - center.z;
      if (dx * dx + dy * dy + dz * dz <= r2) out.push(e);
    }
    return out;
  }

  /** Radial impulse on dynamics; falloff linear. force is impulse (N·s) at center for a 1000kg body scale. */
  explode(center, radius, force, upBias = 0.3) {
    for (const e of this.dynamicsInRadius(center, radius)) {
      const t = e.body.translation();
      _v.set(t.x - center.x, t.y - center.y, t.z - center.z);
      const d = Math.max(_v.length(), 0.3);
      _v.multiplyScalar(1 / d);
      _v.y += upBias;
      _v.normalize();
      const k = (1 - d / radius) * force * Math.min(e.body.mass() / 1000, 4);
      e.body.wakeUp();
      e.body.applyImpulse({ x: _v.x * k, y: _v.y * k, z: _v.z * k }, true);
      e.body.applyTorqueImpulse({ x: (Math.random() - 0.5) * k * 0.3, y: (Math.random() - 0.5) * k * 0.3, z: (Math.random() - 0.5) * k * 0.3 }, true);
    }
  }

  // ---------- stepping ----------

  step(dt) {
    if (dt <= 0) return;
    const n = Math.min(Math.ceil(dt / this.maxSubstep), 4);
    const sub = Math.min(dt / n, 1 / 30);
    this.world.timestep = sub;
    this._flushRemovals();
    for (let i = 0; i < n; i++) {
      this.world.step(this.events);
      this.events.drainCollisionEvents((h1, h2, started) => {
        if (started) this.game.events.emit('physics:collision', { h1, h2 });
      });
      this.events.drainContactForceEvents((ev) => {
        this.game.events.emit('physics:contactForce', {
          h1: ev.collider1(),
          h2: ev.collider2(),
          force: ev.totalForceMagnitude(),
        });
      });
    }
    this._sync();
  }

  _sync() {
    for (const e of this.tracked) {
      if (e.body.isSleeping() && !e.forceSync) continue;
      const t = e.body.translation();
      const r = e.body.rotation();
      if (e.onSync) {
        e.onSync(t, r, e);
      } else if (e.mesh) {
        e.mesh.position.set(t.x, t.y, t.z);
        e.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      }
      if (t.y < -50) e.fellOut = true;
    }
  }
}

export { _q as _tmpQuat };

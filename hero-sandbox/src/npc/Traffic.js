import * as THREE from 'three';
import { G, groups } from '../core/Physics.js';
import { VARIANTS, vehicleGeometry, wheelGeometry, wheelPositions, carMaterial, pickVariant, paintFor, WHEEL_RADIUS } from '../world/destruction/vehicles.js';

/**
 * Traffic: kinematic cars that follow lanes on nav.roads (right-hand traffic), steer with pure pursuit,
 * brake for anything in front (hero, civilians, debris, other cars), and become fully physical props when
 * hit hard (handed to destruction.spawnCar if available, else a local dynamic car).
 *
 * Rendering: one InstancedMesh per vehicle variant plus one for all wheels (spun individually).
 * Special vehicles (runaway truck) use their own mesh but share the driving logic.
 */
const BUDGET = { low: 6, medium: 12, high: 20 };
const SPAWN_MIN = 45;
const SPAWN_MAX = 140;
const DESPAWN = 165;
const CAR_SIZE = new THREE.Vector3(1.9, 1.45, 4.4);

const _m = new THREE.Matrix4();
const _root = new THREE.Matrix4();
const _local = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const _turn = new THREE.Matrix4().makeRotationY(-Math.PI / 2);

export class Traffic {
  constructor(game, manager) {
    this.game = game;
    this.mgr = manager;
    this.nav = manager.nav;
    this.budget = BUDGET[game.quality] ?? 12;
    this.cars = [];
    this.special = [];
    this.wrecks = [];
    this.frame = 0;
    this.respawnDelay = 0;
    if (this.nav.roads.length) this._build();
  }

  _build() {
    const game = this.game;
    const n = this.budget;
    const shadow = game.quality !== 'low';
    const mk = (geo, mat, count) => {
      const m = new THREE.InstancedMesh(geo, mat, count);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
      m.castShadow = shadow;
      for (let i = 0; i < count; i++) m.setMatrixAt(i, _zero);
      game.scene.add(m);
      return m;
    };
    this.mat = carMaterial();
    this.bodies = {};
    for (const v of VARIANTS) {
      const m = mk(vehicleGeometry(v, false), this.mat, n);
      m.count = 0;
      m.setColorAt(0, _c.set(0xffffff));
      this.bodies[v] = m;
    }
    this.iWheel = mk(wheelGeometry(), this.mat, n * 4);
    this.iWheel.setColorAt(0, _c.set(0xffffff));
    this.iWheel.count = 0;
    for (let i = 0; i < n; i++) {
      const car = this._makeVehicle(CAR_SIZE, 1400);
      car.slot = i;
      car.hit = (power, dir) => this.hitVehicle(car, power, dir);
      this.cars.push(car);
    }
  }

  _makeVehicle(size, mass) {
    const R = this.game.R;
    const world = this.game.physics.world;
    const v = {
      kind: 'car',
      slot: -1,
      active: false,
      alive: true,
      pos: new THREE.Vector3(),
      yaw: 0,
      speed: 0,
      maxSpeed: 11,
      road: 0,
      dir: 1,
      lane: 0,
      color: 0xffffff,
      blocked: false,
      blockedT: 0,
      probeT: Math.random() * 0.2,
      scaredT: 0,
      acc: 0,
      wheelRot: 0,
      size,
      mass,
      ignoreBlock: false,
      braceT: 0,
      position: null,
      userData: null,
    };
    v.position = v.pos;
    v.userData = { type: 'npc', npc: v };
    const body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -600, 0));
    const col = world.createCollider(
      R.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2).setCollisionGroups(groups(G.NPC, G.STATIC | G.DEBRIS | G.PROP | G.HERO | G.NPC)),
      body,
    );
    body.setEnabled(false);
    this.game.physics.byHandle.set(col.handle, v.userData);
    v.body = body;
    v.collider = col;
    return v;
  }

  // ------------------------------------------------------------------ lanes
  _laneFrame(v, out, s) {
    // returns lane point at distance s along travel; also sets _f to travel dir
    const r = this.nav.roads[v.road];
    const tx = r.dx * v.dir, tz = r.dz * v.dir;
    const off = (v.lane + 0.5) * r.laneW;
    const sx = v.dir === 1 ? r.ax : r.bx, sz = v.dir === 1 ? r.az : r.bz;
    _f.set(tx, 0, tz);
    return out.set(sx + tx * s + -tz * off, v.pos.y, sz + tz * s + tx * off);
  }

  _progress(v) {
    const r = this.nav.roads[v.road];
    const sx = v.dir === 1 ? r.ax : r.bx, sz = v.dir === 1 ? r.az : r.bz;
    return (v.pos.x - sx) * r.dx * v.dir + (v.pos.z - sz) * r.dz * v.dir;
  }

  _nextRoad(v) {
    const r = this.nav.roads[v.road];
    const opts = v.dir === 1 ? r.endB : r.endA;
    let pick = null;
    if (opts.length) {
      const nonBack = opts.filter((o) => o.ri !== v.road);
      const list = nonBack.length ? nonBack : opts;
      pick = list[(Math.random() * list.length) | 0];
    }
    if (!pick) {
      // dead end: U-turn
      v.dir = -v.dir;
      return;
    }
    v.road = pick.ri;
    v.dir = pick.end === 0 ? 1 : -1;
    v.lane = Math.min(v.lane, this.nav.roads[v.road].lanesPerDir - 1);
  }

  /** Place a vehicle on a random lane of a road near (cx,cz). */
  placeOnRoad(v, cx, cz, minR, maxR, exact = false) {
    const ri = this.nav.randomRoadNear(cx, cz, minR, maxR);
    if (ri < 0) return false;
    const r = this.nav.roads[ri];
    v.road = ri;
    v.dir = Math.random() < 0.5 ? 1 : -1;
    v.lane = (Math.random() * r.lanesPerDir) | 0;
    let s = Math.random() * Math.max(1, r.len - 10) + 5;
    if (exact) {
      // closest point to (cx,cz)
      const sx = v.dir === 1 ? r.ax : r.bx, sz = v.dir === 1 ? r.az : r.bz;
      s = Math.max(4, Math.min(r.len - 4, (cx - sx) * r.dx * v.dir + (cz - sz) * r.dz * v.dir));
    }
    this._laneFrame(v, _p, s);
    if (!exact) {
      const d = Math.hypot(_p.x - cx, _p.z - cz);
      if (d < minR || d > maxR) return false;
    }
    for (const o of this.cars) if (o !== v && o.active && o.pos.distanceToSquared(_p) < 144) return false;
    v.pos.set(_p.x, this.nav.groundY(_p.x, _p.z, 20), _p.z);
    v.yaw = Math.atan2(_f.x, _f.z);
    v.active = true;
    v.alive = true;
    v.blocked = false;
    v.blockedT = 0;
    v.speed = v.maxSpeed * 0.6;
    v.body.setEnabled(true);
    v.body.setTranslation({ x: v.pos.x, y: v.pos.y + v.size.y / 2 + 0.05, z: v.pos.z }, true);
    return true;
  }

  _activateCar(car, fx, fz) {
    car.maxSpeed = 8 + Math.random() * 6;
    if (!this.placeOnRoad(car, fx, fz, this.frame < 3 ? 12 : SPAWN_MIN, SPAWN_MAX)) return false;
    car.variant = pickVariant();
    car.color = paintFor(car.variant);
    return true;
  }

  _deactivate(v) {
    v.active = false;
    v.body.setEnabled(false);
    if (v.mesh) v.mesh.visible = false;
  }

  // ------------------------------------------------------------------ special vehicles
  /** Runaway truck for missions. Returns the vehicle (kind 'truck'). */
  spawnRunaway(cx, cz) {
    if (!this.nav.roads.length) return null;
    const size = new THREE.Vector3(2.6, 3.2, 9);
    const v = this._makeVehicle(size, 9000);
    v.kind = 'truck';
    v.maxSpeed = 24;
    v.ignoreBlock = true;
    v.hit = (power, dir) => this.hitVehicle(v, power, dir);
    let ok = false;
    for (let i = 0; i < 20 && !ok; i++) ok = this.placeOnRoad(v, cx, cz, 0, 120 + i * 20);
    if (!ok) {
      this.game.physics.removeBody(v.body);
      return null;
    }
    v.speed = v.maxSpeed;
    const g = new THREE.Group();
    const cab = new THREE.Mesh(new THREE.BoxGeometry(2.5, 2.6, 2.4), new THREE.MeshStandardMaterial({ color: 0xe8a317, roughness: 0.5, metalness: 0.3 }));
    cab.position.set(0, 1.6, 3.2);
    const box = new THREE.Mesh(new THREE.BoxGeometry(2.6, 3.0, 6.2), new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.7 }));
    box.position.set(0, 1.9, -0.8);
    const glass = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.9, 0.05), new THREE.MeshStandardMaterial({ color: 0x223344, metalness: 0.8, roughness: 0.1 }));
    glass.position.set(0, 2.3, 4.42);
    g.add(cab, box, glass);
    for (const [x, , z] of [[-1.15, 0, 3.0], [1.15, 0, 3.0], [-1.15, 0, -2.2], [1.15, 0, -2.2], [-1.15, 0, -3.4], [1.15, 0, -3.4]]) {
      const w = new THREE.Mesh(wheelGeometry().clone().rotateY(Math.PI / 2), this.mat ?? carMaterial());
      w.scale.setScalar(1.4);
      w.position.set(x, 0.5, z);
      g.add(w);
    }
    g.traverse((o) => (o.castShadow = true));
    this.game.scene.add(g);
    v.mesh = g;
    this.special.push(v);
    return v;
  }

  removeSpecial(v) {
    const i = this.special.indexOf(v);
    if (i >= 0) this.special.splice(i, 1);
    if (v.mesh && !v.wrecked) this.game.scene.remove(v.mesh);
    if (v.body) this.game.physics.removeBody(v.body);
    v.active = false;
    v.body = null;
  }

  // ------------------------------------------------------------------ damage
  hitVehicle(v, power, dir) {
    if (!v.active) return;
    if (power >= (v.kind === 'truck' ? 1500 : 450)) this.wreck(v, dir, power);
    else v.scaredT = 3;
  }

  damageSphere(info) {
    const { center, radius, power } = info;
    const all = [this.cars, this.special];
    for (const list of all)
      for (const v of list) {
        if (!v.active) continue;
        const r = radius + v.size.z * 0.4;
        const d = v.pos.distanceTo(center);
        if (d > r) continue;
        const f = power * (1 - d / r);
        _v.set(v.pos.x - center.x, 0.4, v.pos.z - center.z).normalize();
        if (info.direction) _v.lerp(info.direction, 0.5).normalize();
        if (f >= (v.kind === 'truck' ? 1500 : 450)) this.wreck(v, _v, f, info.source !== 'enemy');
        else if (f > 30) v.scaredT = 2.5;
      }
    // nearby drivers stop
    for (const v of this.cars) if (v.active && v.pos.distanceToSquared(center) < (radius * 3 + 20) ** 2) v.scaredT = Math.max(v.scaredT, 3);
  }

  onImpact(v, force, other) {
    const lv = other?.linvel?.();
    if (!lv) return;
    const sp = Math.hypot(lv.x, lv.y, lv.z);
    const m = other.mass?.() ?? 500;
    const power = (m * sp * sp) / 2000;
    if (power > 300) this.wreck(v, _v.set(lv.x, lv.y, lv.z).normalize(), power, true);
  }

  /** Convert a driving vehicle into a fully physical prop. */
  wreck(v, dir, power, byHero = true) {
    if (!v.active) return;
    const game = this.game;
    _f.set(Math.sin(v.yaw), 0, Math.cos(v.yaw));
    const k = Math.min(power / v.mass, 40) * 1.2;
    const vel = new THREE.Vector3().copy(_f).multiplyScalar(v.speed).addScaledVector(dir ?? _up, k);
    const pos = v.pos.clone();
    const yaw = v.yaw;
    if (v.kind === 'truck') {
      v.wrecked = true;
      v.speed = 0;
    }
    let prop = null;
    if (v.kind === 'car' && typeof game.destruction?.spawnCar === 'function') {
      try {
        prop = game.destruction.spawnCar(pos, yaw - Math.PI / 2, v.color, v.variant);
      } catch (e) {
        console.warn('spawnCar failed', e);
        prop = null;
      }
    }
    const body = prop?.entry?.body ?? prop?.body ?? null;
    if (prop && body) {
      body.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
      body.setAngvel({ x: (Math.random() - 0.5) * k * 0.3, y: (Math.random() - 0.5) * k * 0.3, z: (Math.random() - 0.5) * k * 0.3 }, true);
    } else if (!prop) {
      this._localWreck(v, pos, yaw, vel, k);
    }
    if (v.kind === 'truck') {
      // the truck's own mesh becomes the physical prop
      v.active = false;
      game.physics.removeBody(v.body);
      v.body = null;
    } else this._deactivate(v);
    game.events.emit('npc:carWrecked', { npc: v, byHero });
    game.audio?.play?.('crumble', { position: pos, volume: 0.8 });
  }

  _localWreck(v, pos, yaw, vel, k) {
    const game = this.game;
    let mesh = v.mesh;
    if (!mesh) {
      mesh = new THREE.Group();
      const geo = vehicleGeometry(v.variant ?? 'sedan').clone().rotateY(-Math.PI / 2).translate(0, -v.size.y / 2, 0);
      const body = new THREE.InstancedMesh(geo, this.mat, 1); // instanced so the paint colour applies
      body.setMatrixAt(0, _m.identity());
      body.setColorAt(0, _c.set(v.color));
      body.userData.ownGeometry = true;
      mesh.add(body);
      mesh.traverse((o) => (o.castShadow = game.quality !== 'low'));
      game.scene.add(mesh);
    } else {
      // special vehicle: re-centre its children on the box centre
      for (const ch of mesh.children) ch.position.y -= v.size.y / 2;
    }
    mesh.visible = true;
    _q.setFromAxisAngle(_up, yaw);
    const vol = v.size.x * v.size.y * v.size.z;
    const entry = game.physics.addDynamic(mesh, { type: 'box', size: v.size }, {
      position: new THREE.Vector3(pos.x, pos.y + v.size.y / 2 + 0.05, pos.z),
      quaternion: _q.clone(),
      density: v.mass / vol,
      group: G.PROP,
      velocity: vel,
      angvel: { x: (Math.random() - 0.5) * k * 0.2, y: (Math.random() - 0.5) * k * 0.2, z: (Math.random() - 0.5) * k * 0.2 },
      userData: { type: 'prop', kind: v.kind, grabbable: true, mass: v.mass },
      contactEvents: true,
    });
    entry.forceSync = false;
    this.wrecks.push({ entry, mesh, t: 0 });
    const maxW = this.game.quality === 'low' ? 4 : 8;
    while (this.wrecks.length > maxW) this._removeWreck(this.wrecks[0]);
  }

  _removeWreck(w) {
    const i = this.wrecks.indexOf(w);
    if (i >= 0) this.wrecks.splice(i, 1);
    this.game.physics.remove(w.entry);
    this.game.scene.remove(w.mesh);
    w.mesh.traverse((o) => {
      if (!o.userData.ownGeometry) return;
      o.geometry.dispose();
      o.dispose();
    });
  }

  // ------------------------------------------------------------------ update
  update(dt, focus) {
    this.frame++;
    if (!this.cars.length && !this.special.length) return;
    // keep budget filled
    this.respawnDelay -= dt;
    if (this.respawnDelay <= 0) {
      let tries = this.frame < 3 ? this.budget * 3 : 1;
      for (const car of this.cars) {
        if (tries <= 0) break;
        if (car.active) continue;
        this._activateCar(car, focus.x, focus.z);
        tries--;
      }
      this.respawnDelay = 0.25;
    }
    for (const car of this.cars) {
      if (!car.active) continue;
      const d2 = car.pos.distanceToSquared(focus);
      if (d2 > DESPAWN * DESPAWN || (car.blockedT > 12 && d2 > 50 * 50)) {
        this._deactivate(car);
        continue;
      }
      car.acc += dt;
      if (d2 > 70 * 70 && (this.frame + car.slot) % 2 !== 0) continue;
      const step = car.acc;
      car.acc = 0;
      this._drive(car, step);
    }
    if (this.bodies) this._renderCars();
    for (const v of this.special) {
      if (!v.active) continue;
      this._drive(v, dt);
      v.mesh.position.copy(v.pos);
      v.mesh.rotation.set(0, v.yaw, 0);
    }
    for (let i = this.wrecks.length - 1; i >= 0; i--) {
      const w = this.wrecks[i];
      w.t += dt;
      const t = w.entry.body.translation();
      if (w.entry.fellOut || (w.t > 20 && (t.x - focus.x) ** 2 + (t.z - focus.z) ** 2 > 200 * 200)) this._removeWreck(w);
    }
  }

  _drive(v, dt) {
    if (dt <= 0) return;
    const r = this.nav.roads[v.road];
    let s = this._progress(v);
    if (s > r.len - 5) {
      this._nextRoad(v);
      s = Math.max(0, this._progress(v));
    }
    const look = 5 + v.speed * 0.5;
    const r2 = this.nav.roads[v.road];
    this._laneFrame(v, _p, Math.min(s + look, r2.len));
    // steering (pure pursuit)
    const tyaw = Math.atan2(_p.x - v.pos.x, _p.z - v.pos.z);
    let dy = tyaw - v.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    const turnRate = 0.6 + Math.min(v.speed, 12) * 0.12;
    v.yaw += Math.max(-turnRate * dt, Math.min(turnRate * dt, dy));
    _f.set(Math.sin(v.yaw), 0, Math.cos(v.yaw));

    // obstacle probe
    v.probeT -= dt;
    if (v.probeT <= 0) {
      v.probeT = 0.15;
      v.blocked = false;
      if (!v.ignoreBlock) {
        _v.set(v.pos.x + _f.x * (v.size.z / 2 + 0.3), v.pos.y + 0.8, v.pos.z + _f.z * (v.size.z / 2 + 0.3));
        const hit = this.game.physics.raycast(_v, _f, 3 + v.speed * 0.9, G.HERO | G.NPC | G.PROP | G.DEBRIS, v.body);
        if (hit) v.blocked = true;
        // ray misses cars that are slightly offset in lane curves -> proximity check
        if (!v.blocked)
          for (const o of this.cars) {
            if (o === v || !o.active) continue;
            const dx = o.pos.x - v.pos.x, dz = o.pos.z - v.pos.z;
            const dd = dx * dx + dz * dz;
            if (dd > 100) continue;
            const fwd = dx * _f.x + dz * _f.z;
            if (fwd > 0 && fwd * fwd > dd * 0.8) {
              v.blocked = true;
              break;
            }
          }
      }
    }
    v.scaredT -= dt;
    v.blockedT = v.blocked ? v.blockedT + dt : 0;
    let target = v.blocked || v.scaredT > 0 ? 0 : v.maxSpeed * (Math.abs(dy) > 0.35 ? 0.55 : 1);
    if (v.kind === 'truck') target = v.braceT > 0 ? 0 : v.maxSpeed;
    const a = target < v.speed ? (v.kind === 'truck' ? 9 : 9) : 3;
    v.speed += Math.max(-a * dt, Math.min(a * dt, target - v.speed));
    v.pos.x += _f.x * v.speed * dt;
    v.pos.z += _f.z * v.speed * dt;
    v.wheelRot += (v.speed * dt) / 0.36;
    if (v.body) {
      v.body.setNextKinematicTranslation({ x: v.pos.x, y: v.pos.y + v.size.y / 2 + 0.05, z: v.pos.z });
      _q.setFromAxisAngle(_up, v.yaw);
      v.body.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    }
  }

  /** Pack every active car into the instanced meshes of its variant. */
  _renderCars() {
    for (const k in this.bodies) this.bodies[k].count = 0;
    let wheels = 0;
    for (const v of this.cars) {
      if (!v.active) continue;
      _q.setFromAxisAngle(_up, v.yaw);
      _root.compose(v.pos, _q, _s);
      // vehicle models face +x, traffic heading is +z
      const mesh = this.bodies[v.variant];
      const i = mesh.count++;
      mesh.setMatrixAt(i, _m.multiplyMatrices(_root, _turn));
      mesh.setColorAt(i, _c.set(v.color));
      for (const [x, y, z] of wheelPositions(v.variant)) {
        const k = y / WHEEL_RADIUS;
        _local.makeRotationZ(-v.wheelRot).scale(_v.set(k, k, 1)).setPosition(x, y, z);
        this.iWheel.setMatrixAt(wheels++, _m.multiplyMatrices(_root, _turn).multiply(_local));
      }
    }
    this.iWheel.count = wheels;
    for (const m of [...Object.values(this.bodies), this.iWheel]) {
      m.visible = m.count > 0;
      m.instanceMatrix.needsUpdate = true;
      if (m !== this.iWheel) m.instanceColor.needsUpdate = true;
    }
  }

  get activeCount() {
    let n = 0;
    for (const c of this.cars) if (c.active) n++;
    return n;
  }
}

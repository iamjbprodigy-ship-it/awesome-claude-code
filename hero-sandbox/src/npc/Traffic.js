import * as THREE from 'three';
import { G, groups } from '../core/Physics.js';

/**
 * Traffic: kinematic cars that follow lanes on nav.roads (right-hand traffic), steer with pure pursuit,
 * brake for anything in front (hero, civilians, debris, other cars), and become fully physical props when
 * hit hard (handed to destruction.spawnCar if available, else a local dynamic car).
 *
 * Rendering: InstancedMesh for car bodies / cabins / wheels / lights (4 draw calls total).
 * Special vehicles (runaway truck) use their own mesh but share the driving logic.
 */
const BUDGET = { low: 6, medium: 12, high: 20 };
const SPAWN_MIN = 45;
const SPAWN_MAX = 140;
const DESPAWN = 165;
const CAR_COLORS = [0xc0392b, 0x2c3e50, 0xecf0f1, 0x16a085, 0xf1c40f, 0x7f8c8d, 0x2980b9, 0x111111, 0x8e44ad, 0xd35400, 0x95a5a6];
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
const WHEELS = [[-0.92, 0.36, 1.4], [0.92, 0.36, 1.4], [-0.92, 0.36, -1.4], [0.92, 0.36, -1.4]];
const LIGHTS = [[-0.62, 0.72, 2.21, 0xfff3c4], [0.62, 0.72, 2.21, 0xfff3c4], [-0.66, 0.75, -2.21, 0xff2222], [0.66, 0.75, -2.21, 0xff2222]];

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
    this.geo = {
      body: new THREE.BoxGeometry(1.9, 0.72, 4.4),
      cabin: new THREE.BoxGeometry(1.7, 0.62, 2.3),
      wheel: new THREE.CylinderGeometry(0.36, 0.36, 0.26, 10).rotateZ(Math.PI / 2),
      light: new THREE.BoxGeometry(0.34, 0.16, 0.06),
    };
    this.mats = {
      body: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.5 }),
      cabin: new THREE.MeshStandardMaterial({ color: 0x1b2633, roughness: 0.15, metalness: 0.7 }),
      wheel: new THREE.MeshLambertMaterial({ color: 0x151515 }),
      light: new THREE.MeshBasicMaterial({ color: 0xffffff }),
    };
    this.iBody = mk(this.geo.body, this.mats.body, n);
    this.iCabin = mk(this.geo.cabin, this.mats.cabin, n);
    this.iWheel = mk(this.geo.wheel, this.mats.wheel, n * 4);
    this.iLight = mk(this.geo.light, this.mats.light, n * 4);
    this.iLight.castShadow = false;
    for (let i = 0; i < n * 4; i++) this.iLight.setColorAt(i, _c.set(LIGHTS[i % 4][3]));
    this.iBody.setColorAt(0, _c.set(0xffffff));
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
    car.color = CAR_COLORS[(Math.random() * CAR_COLORS.length) | 0];
    this.iBody.setColorAt(car.slot, _c.set(car.color));
    this.iBody.instanceColor.needsUpdate = true;
    return true;
  }

  _deactivate(v) {
    v.active = false;
    v.body.setEnabled(false);
    if (v.slot >= 0) {
      this.iBody.setMatrixAt(v.slot, _zero);
      this.iCabin.setMatrixAt(v.slot, _zero);
      for (let k = 0; k < 4; k++) {
        this.iWheel.setMatrixAt(v.slot * 4 + k, _zero);
        this.iLight.setMatrixAt(v.slot * 4 + k, _zero);
      }
    }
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
      const w = new THREE.Mesh(this.geo?.wheel ?? new THREE.CylinderGeometry(0.36, 0.36, 0.26, 10).rotateZ(Math.PI / 2), this.mats?.wheel ?? new THREE.MeshLambertMaterial({ color: 0x151515 }));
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
        prop = game.destruction.spawnCar(pos, yaw, v.color);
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
      const body = new THREE.Mesh(this.geo.body, new THREE.MeshStandardMaterial({ color: v.color, roughness: 0.5, metalness: 0.4 }));
      body.position.y = 0.6 - v.size.y / 2;
      const cab = new THREE.Mesh(this.geo.cabin, this.mats.cabin);
      cab.position.set(0, 1.25 - v.size.y / 2, -0.2);
      mesh.add(body, cab);
      for (const [x, y, z] of WHEELS) {
        const w = new THREE.Mesh(this.geo.wheel, this.mats.wheel);
        w.position.set(x, y - v.size.y / 2, z);
        mesh.add(w);
      }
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
      this._renderCar(car);
    }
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
    if (this.iBody) {
      this.iBody.instanceMatrix.needsUpdate = true;
      this.iCabin.instanceMatrix.needsUpdate = true;
      this.iWheel.instanceMatrix.needsUpdate = true;
      this.iLight.instanceMatrix.needsUpdate = true;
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

  _renderCar(v) {
    _q.setFromAxisAngle(_up, v.yaw);
    _root.compose(v.pos, _q, _s);
    const i = v.slot;
    _local.makeTranslation(0, 0.62, 0);
    this.iBody.setMatrixAt(i, _m.multiplyMatrices(_root, _local));
    _local.makeTranslation(0, 1.28, -0.25);
    this.iCabin.setMatrixAt(i, _m.multiplyMatrices(_root, _local));
    for (let k = 0; k < 4; k++) {
      const w = WHEELS[k];
      _local.makeRotationX(v.wheelRot).setPosition(w[0], w[1], w[2]);
      this.iWheel.setMatrixAt(i * 4 + k, _m.multiplyMatrices(_root, _local));
      const l = LIGHTS[k];
      _local.makeTranslation(l[0], l[1], l[2]);
      this.iLight.setMatrixAt(i * 4 + k, _m.multiplyMatrices(_root, _local));
    }
  }

  get activeCount() {
    let n = 0;
    for (const c of this.cars) if (c.active) n++;
    return n;
  }
}

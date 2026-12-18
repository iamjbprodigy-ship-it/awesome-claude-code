import * as THREE from 'three';
import { G } from '../core/Physics.js';
import { createCapsule, toRagdoll, toKinematic } from './bodies.js';

/**
 * Civilians: instanced low-poly crowds that walk sidewalks around the hero, panic & flee from damage,
 * get knocked down (dynamic capsule) and get back up — or are "KO'd" and later vanish (teen rating: no gore).
 *
 * Rendering: 4 InstancedMeshes (torso, head, legs x2, arms x2) => 4 draw calls for the whole crowd.
 * Pool size = budget + RESERVE (reserved slots are used by missions: trapped/carried civilians).
 */
const BUDGET = { low: 25, medium: 50, high: 90 };
const RESERVE = 6;
const SPAWN_MIN = 28;
const SPAWN_MAX = 135;
const DESPAWN = 155;
const NEAR = 60;

const SHIRTS = [0xd94f4f, 0x4f7fd9, 0x3fae6a, 0xe0b23c, 0x8a5bd1, 0xeeeeee, 0x333333, 0xe07a3c, 0x2bb3b3, 0xc2c2c2, 0x8b2f4f, 0x5a6b2f];
const PANTS = [0x2a3550, 0x333333, 0x5a4a3a, 0x6b6b6b, 0x1f2a44, 0x7a6a4a, 0x22302a];
const SKIN = [0xf1c7a5, 0xd8a27c, 0xb57a52, 0x8a5634, 0x5e3a22, 0xe8b894];

const _m = new THREE.Matrix4();
const _root = new THREE.Matrix4();
const _local = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const _offDown = new THREE.Matrix4().makeTranslation(0, -0.85, 0);

export class Crowd {
  constructor(game, manager) {
    this.game = game;
    this.mgr = manager;
    this.nav = manager.nav;
    this.budget = BUDGET[game.quality] ?? 50;
    this.size = this.budget + RESERVE;
    this.civs = [];
    this.frame = 0;
    this._build();
  }

  _build() {
    const game = this.game;
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const mk = (geo, n) => {
      const m = new THREE.InstancedMesh(geo, mat, n);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
      m.castShadow = game.quality !== 'low';
      m.receiveShadow = false;
      for (let i = 0; i < n; i++) m.setMatrixAt(i, _zero);
      m.setColorAt(0, _c.set(0xffffff));
      game.scene.add(m);
      return m;
    };
    this.torso = mk(new THREE.BoxGeometry(0.44, 0.6, 0.26), this.size);
    this.head = mk(new THREE.IcosahedronGeometry(0.13, 1), this.size);
    this.legs = mk(new THREE.BoxGeometry(0.17, 0.88, 0.19).translate(0, -0.44, 0), this.size * 2);
    this.arms = mk(new THREE.BoxGeometry(0.11, 0.62, 0.12).translate(0, -0.31, 0), this.size * 2);

    for (let i = 0; i < this.size; i++) {
      const npc = {
        kind: 'civilian',
        slot: i,
        active: false,
        reserved: false,
        alive: true,
        state: 'off',
        stateTime: 0,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        goal: new THREE.Vector3(),
        yaw: 0,
        speed: 1.4,
        walkSpeed: 1.4,
        phase: Math.random() * 10,
        flee: new THREE.Vector3(),
        downQuat: new THREE.Quaternion(),
        downPos: new THREE.Vector3(),
        ko: false,
        vanish: 0,
        probeT: Math.random(),
        acc: 0,
        ragdoll: false,
        capsuleCenter: 0.85,
        carrier: null,
        position: null,
        userData: null,
      };
      npc.position = npc.pos;
      npc.userData = { type: 'npc', npc };
      const { body, collider } = createCapsule(game, 0, -500 - i * 3, 0, 0.55, 0.3, npc.userData, 75);
      body.setEnabled(false);
      npc.body = body;
      npc.collider = collider;
      npc.hit = (power, dir) => this.hitCiv(npc, power, dir);
      this.civs.push(npc);
    }
  }

  get activeCount() {
    let n = 0;
    for (const c of this.civs) if (c.active) n++;
    return n;
  }

  // ------------------------------------------------------------------ spawning
  _activate(c, x, y, z) {
    c.active = true;
    c.alive = true;
    c.ko = false;
    c.vanish = 0;
    c.state = 'walk';
    c.stateTime = 0;
    c.carrier = null;
    c.pos.set(x, y, z);
    c.vel.set(0, 0, 0);
    c.yaw = Math.random() * Math.PI * 2;
    c.walkSpeed = 1.2 + Math.random() * 0.5;
    c.speed = c.walkSpeed;
    c.body.setEnabled(true);
    toKinematic(this.game, c, x, y, z);
    // looks
    const i = c.slot;
    const shirt = SHIRTS[(Math.random() * SHIRTS.length) | 0];
    const pants = PANTS[(Math.random() * PANTS.length) | 0];
    this.torso.setColorAt(i, _c.set(shirt));
    this.arms.setColorAt(i * 2, _c);
    this.arms.setColorAt(i * 2 + 1, _c);
    this.head.setColorAt(i, _c.set(SKIN[(Math.random() * SKIN.length) | 0]));
    this.legs.setColorAt(i * 2, _c.set(pants));
    this.legs.setColorAt(i * 2 + 1, _c);
    this.torso.instanceColor.needsUpdate = this.head.instanceColor.needsUpdate = true;
    this.legs.instanceColor.needsUpdate = this.arms.instanceColor.needsUpdate = true;
    this._pickGoal(c);
  }

  _deactivate(c) {
    if (c.ragdoll) toKinematic(this.game, c, 0, -500, 0);
    c.active = false;
    c.reserved = false;
    c.state = 'off';
    c.carrier = null;
    c.body.setEnabled(false);
    const i = c.slot;
    this.torso.setMatrixAt(i, _zero);
    this.head.setMatrixAt(i, _zero);
    this.legs.setMatrixAt(i * 2, _zero);
    this.legs.setMatrixAt(i * 2 + 1, _zero);
    this.arms.setMatrixAt(i * 2, _zero);
    this.arms.setMatrixAt(i * 2 + 1, _zero);
  }

  /** Spawn one civilian in the ring around focus. */
  _spawn(c, fx, fz, initial) {
    if (!this.nav.randomWalkPoint(fx, fz, initial ? 6 : SPAWN_MIN, initial ? 100 : SPAWN_MAX, _v)) return false;
    this._activate(c, _v.x, _v.y, _v.z);
    return true;
  }

  /** Reserve a civilian for missions (trapped/carried). Returns npc or null. */
  spawnSpecial(pos, state = 'trapped') {
    let c = this.civs.find((x) => !x.active);
    if (!c) c = this.civs.find((x) => x.active && !x.reserved && x.state === 'walk');
    if (!c) return null;
    if (c.active) this._deactivate(c);
    this._activate(c, pos.x, pos.y, pos.z);
    c.reserved = true;
    c.state = state;
    return c;
  }

  release(c) {
    if (!c) return;
    c.reserved = false;
    c.carrier = null;
    if (c.active && (c.state === 'trapped' || c.state === 'carried')) {
      c.body.setEnabled(true);
      toKinematic(this.game, c, c.pos.x, this.nav.groundY(c.pos.x, c.pos.z, c.pos.y + 3), c.pos.z);
      c.state = 'walk';
      this._pickGoal(c);
    }
  }

  // ------------------------------------------------------------------ behaviours
  _pickGoal(c) {
    const hx = Math.sin(c.yaw), hz = Math.cos(c.yaw);
    if (this.nav.nearWalkPoint(c.pos.x, c.pos.z, 6, 34, hx, hz, c.goal)) {
      // avoid walking through buildings: one chest-height ray
      _dir.set(c.goal.x - c.pos.x, 0, c.goal.z - c.pos.z);
      const len = _dir.length();
      if (len > 0.1) {
        _dir.multiplyScalar(1 / len);
        _v.set(c.pos.x, c.pos.y + 1.2, c.pos.z);
        const hit = this.game.physics.raycast(_v, _dir, len, G.STATIC);
        if (hit) c.goal.set(c.pos.x - hx * 6, c.pos.y, c.pos.z - hz * 6); // turn back
      }
    } else {
      c.goal.set(c.pos.x + (Math.random() - 0.5) * 20, c.pos.y, c.pos.z + (Math.random() - 0.5) * 20);
    }
  }

  /** Panic everyone within radius of (x,z) for `dur` seconds. */
  panic(x, z, radius, dur = 8) {
    const r2 = radius * radius;
    for (const c of this.civs) {
      if (!c.active || c.reserved) continue;
      if (c.state !== 'walk' && c.state !== 'idle' && c.state !== 'flee') continue;
      const dx = c.pos.x - x, dz = c.pos.z - z;
      if (dx * dx + dz * dz > r2) continue;
      c.state = 'flee';
      c.stateTime = -Math.random() * 0.4; // staggered reaction
      c.panicDur = dur * (0.7 + Math.random() * 0.6);
      c.flee.set(x, 0, z);
      c.speed = 4.8 + Math.random() * 1.6;
      this._fleeGoal(c);
    }
  }

  _fleeGoal(c) {
    _dir.set(c.pos.x - c.flee.x, 0, c.pos.z - c.flee.z);
    if (_dir.lengthSq() < 0.01) _dir.set(Math.random() - 0.5, 0, Math.random() - 0.5);
    _dir.normalize();
    // prefer a walk point away from danger
    if (!this.nav.nearWalkPoint(c.pos.x, c.pos.z, 10, 38, _dir.x, _dir.z, c.goal)) c.goal.set(c.pos.x + _dir.x * 20, c.pos.y, c.pos.z + _dir.z * 20);
    _v.set(c.goal.x - c.pos.x, 0, c.goal.z - c.pos.z).normalize();
    if (_v.dot(_dir) < 0.2) c.goal.set(c.pos.x + _dir.x * 20, c.pos.y, c.pos.z + _dir.z * 20);
  }

  /** Knock down with an impulse (N·s). */
  knock(c, ix, iy, iz, ko = false, byHero = true) {
    if (!c.active) return;
    if (c.state === 'carried' || c.state === 'vanish') return;
    if (c.state === 'trapped') c.reserved = false;
    const wasDown = c.state === 'down' || c.state === 'ko';
    if (!c.body.isEnabled()) c.body.setEnabled(true);
    toRagdoll(this.game, c, ix, iy, iz, 0.6);
    c.state = 'down';
    c.stateTime = 0;
    c.ko = c.ko || ko;
    if (!wasDown) this.game.events.emit('npc:knocked', { npc: c, ko: c.ko, byHero });
    if (ko && !wasDown) this.game.events.emit('npc:ko', { npc: c, byHero });
  }

  hitCiv(c, power, dir) {
    const J = Math.min(Math.max(power * 1.5, 60), 2400);
    _dir.copy(dir ?? _up).normalize();
    this.knock(c, _dir.x * J, (Math.max(_dir.y, 0) + 0.35) * J, _dir.z * J, power > 350);
  }

  damageSphere(info) {
    const { center, radius, power } = info;
    const byHero = info.source !== 'enemy' && info.source !== 'incident';
    const r = radius + 0.4;
    for (const c of this.civs) {
      if (!c.active || c.state === 'carried') continue;
      const p = c.ragdoll ? c.body.translation() : c.pos;
      const cy = c.ragdoll ? p.y : p.y + 0.9;
      const dx = p.x - center.x, dy = cy - center.y, dz = p.z - center.z;
      const d = Math.hypot(dx, dy, dz);
      if (d > r) continue;
      const f = power * (1 - d / r);
      if (f < 15) continue;
      if (info.kind === 'ice' && f < 250) continue; // frost freezes (NPCManager status), doesn't bowl people over
      _dir.set(dx, 0, dz);
      if (_dir.lengthSq() < 1e-4) _dir.set(Math.random() - 0.5, 0, Math.random() - 0.5);
      _dir.normalize();
      if (info.direction) _dir.lerp(_v.copy(info.direction).setY(0).normalize(), 0.5).normalize();
      const J = Math.min(Math.max(f * 1.6, 70), 2400);
      this.knock(c, _dir.x * J, J * 0.45, _dir.z * J, f > 350, byHero);
    }
    const pr = Math.min(130, radius * 3 + 12 + Math.sqrt(Math.max(power, 0)) * 0.45);
    this.panic(center.x, center.z, pr, 6 + Math.min(power / 2000, 6));
  }

  /** Called on Rapier contact-force events (thrown cars, debris, ...). */
  onImpact(c, force, other) {
    if (!c.active || c.state === 'carried') return;
    const lv = other?.linvel?.() ?? { x: 0, y: 0, z: 0 };
    const sp = Math.hypot(lv.x, lv.y, lv.z);
    if (sp < 2.5) return;
    const k = 75 * Math.min(sp, 25) * 0.7;
    this.knock(c, (lv.x / sp) * k, k * 0.4, (lv.z / sp) * k, sp > 14, true);
  }

  // ------------------------------------------------------------------ update
  update(dt, focus) {
    this.frame++;
    const hero = this.game.hero;
    let active = 0;
    for (const c of this.civs) if (c.active && !c.reserved) active++;
    // fill budget (a few per frame to spread cost)
    let spawns = this.frame < 3 ? this.budget : 2;
    if (active < this.budget) {
      for (const c of this.civs) {
        if (spawns <= 0 || active >= this.budget) break;
        if (c.active) continue;
        if (this._spawn(c, focus.x, focus.z, this.frame < 3)) active++;
        spawns--;
      }
    }

    const heroFast = hero && hero.alive && hero.velocity.lengthSq() > 49;
    for (const c of this.civs) {
      if (!c.active) continue;
      const dx = c.pos.x - focus.x, dz = c.pos.z - focus.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > DESPAWN * DESPAWN && !c.reserved) {
        this._deactivate(c);
        continue;
      }
      // LOD: far NPCs tick every 3rd frame
      c.acc += dt;
      if (d2 > NEAR * NEAR && (this.frame + c.slot) % 3 !== 0) continue;
      const step = c.acc;
      c.acc = 0;
      // hero body-check
      if (heroFast && d2 < 100 && !c.ragdoll && c.state !== 'carried') {
        const hp = hero.position;
        const rr = 0.9 + 0.5 * hero.scale;
        if (Math.abs(hp.y + 0.9 - (c.pos.y + 0.9)) < 1.6 * hero.scale && (hp.x - c.pos.x) ** 2 + (hp.z - c.pos.z) ** 2 < rr * rr) {
          const v = hero.velocity;
          this.knock(c, v.x * 55, 120 + Math.abs(v.y) * 20, v.z * 55, v.length() > 25, true);
          this.panic(c.pos.x, c.pos.z, 18, 6);
        }
      }
      let k = 1;
      if (c.frozen > 0 || c.slowT > 0 || c.burnT > 0) {
        k = this.mgr.statusTick(c, step);
        if (c.burnT > 0 && (c.state === 'walk' || c.state === 'idle' || (c.state === 'flee' && c.stateTime > 2))) {
          // on fire: run around in panic (no injuries modelled — teen rating)
          c.state = 'flee';
          c.stateTime = 0;
          c.panicDur = c.burnT + 2;
          c.speed = 5.5;
          c.flee.set(c.pos.x + (Math.random() - 0.5) * 4, 0, c.pos.z + (Math.random() - 0.5) * 4);
          this._fleeGoal(c);
        }
      }
      this._tick(c, step * k);
      this._render(c);
    }
    this.torso.instanceMatrix.needsUpdate = true;
    this.head.instanceMatrix.needsUpdate = true;
    this.legs.instanceMatrix.needsUpdate = true;
    this.arms.instanceMatrix.needsUpdate = true;
  }

  _tick(c, dt) {
    c.stateTime += dt;
    switch (c.state) {
      case 'walk':
      case 'flee': {
        if (c.state === 'flee' && c.stateTime < 0) return; // reaction delay
        const fleeing = c.state === 'flee';
        _v.set(c.goal.x - c.pos.x, 0, c.goal.z - c.pos.z);
        const dist = _v.length();
        if (dist < 1.2) {
          if (fleeing) this._fleeGoal(c);
          else if (Math.random() < 0.12) {
            c.state = 'idle';
            c.stateTime = 0;
            c.idleDur = 2 + Math.random() * 4;
            c.vel.set(0, 0, 0);
            return;
          } else this._pickGoal(c);
          return;
        }
        _v.multiplyScalar(1 / dist);
        // obstacle probe
        c.probeT -= dt;
        if (c.probeT <= 0) {
          c.probeT = fleeing ? 0.3 : 0.6;
          _p.set(c.pos.x, c.pos.y + 1.0, c.pos.z);
          const hit = this.game.physics.raycast(_p, _v, fleeing ? 2.5 : 1.6, G.STATIC | G.DEBRIS | G.PROP, c.body);
          if (hit) {
            // sidestep: rotate goal 90° away
            const s = Math.random() < 0.5 ? 1 : -1;
            c.goal.set(c.pos.x - _v.z * s * 8 - _v.x * 2, c.pos.y, c.pos.z + _v.x * s * 8 - _v.z * 2);
            return;
          }
        }
        let targetYaw = Math.atan2(_v.x, _v.z);
        let dy = targetYaw - c.yaw;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        c.yaw += dy * Math.min(1, dt * (fleeing ? 10 : 5));
        const sp = c.speed;
        c.vel.set(Math.sin(c.yaw) * sp, 0, Math.cos(c.yaw) * sp);
        c.pos.x += c.vel.x * dt;
        c.pos.z += c.vel.z * dt;
        c.pos.y += (c.goal.y - c.pos.y) * Math.min(1, dt * 2);
        c.phase += dt * sp * 4.2;
        c.body.setNextKinematicTranslation({ x: c.pos.x, y: c.pos.y + c.capsuleCenter, z: c.pos.z });
        if (fleeing && c.stateTime > (c.panicDur ?? 8)) {
          c.state = 'walk';
          c.speed = c.walkSpeed;
          this._pickGoal(c);
        }
        break;
      }
      case 'idle':
        c.phase += dt * 0.5;
        if (c.stateTime > c.idleDur) {
          c.state = 'walk';
          c.stateTime = 0;
          this._pickGoal(c);
        }
        break;
      case 'down': {
        const t = c.body.translation();
        c.pos.set(t.x, t.y - c.capsuleCenter, t.z);
        const lv = c.body.linvel();
        const slow = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z < 0.5;
        if (t.y < -40) {
          this._deactivate(c);
          return;
        }
        if (c.stateTime > (c.ko ? 1.5 : 2.2) && slow) {
          const r = c.body.rotation();
          c.downQuat.set(r.x, r.y, r.z, r.w);
          c.downPos.set(t.x, t.y, t.z);
          const gy = this.nav.groundY(t.x, t.z, t.y + 2);
          c.pos.set(t.x, gy, t.z);
          toKinematic(this.game, c, t.x, gy, t.z);
          c.stateTime = 0;
          c.state = c.ko ? 'ko' : 'getup';
          if (c.ko) c.body.setEnabled(false); // lie still, don't block
        }
        break;
      }
      case 'getup':
        if (c.stateTime > 0.9) {
          c.state = 'flee';
          c.stateTime = 0;
          c.panicDur = 6;
          c.speed = 5;
          const h = this.game.hero;
          c.flee.copy(h ? h.position : c.pos);
          this._fleeGoal(c);
        }
        break;
      case 'ko':
        if (c.stateTime > 6) {
          c.state = 'vanish';
          c.stateTime = 0;
        }
        break;
      case 'vanish':
        if (c.stateTime > 1) this._deactivate(c);
        break;
      case 'trapped':
        c.phase += dt * 6;
        break;
      case 'carried': {
        const h = c.carrier;
        if (!h) break;
        const s = h.scale ?? 1;
        c.yaw = h.facing ?? 0;
        c.pos.set(h.position.x + Math.cos(c.yaw) * 0.55 * s, h.position.y + 0.35 * s, h.position.z - Math.sin(c.yaw) * 0.55 * s);
        c.phase += dt * 3;
        break;
      }
    }
  }

  _render(c) {
    const i = c.slot;
    let legA = 0, armA = 0, armZ = 0.08, scale = 1;
    switch (c.state) {
      case 'down':
      case 'ko':
      case 'vanish':
      case 'getup': {
        if (c.state === 'down') {
          const t = c.body.translation();
          const r = c.body.rotation();
          _p.set(t.x, t.y, t.z);
          _q.set(r.x, r.y, r.z, r.w);
        } else if (c.state === 'getup') {
          const k = Math.min(c.stateTime / 0.9, 1);
          _q2.setFromAxisAngle(_up, c.yaw);
          _q.copy(c.downQuat).slerp(_q2, k * k);
          _p.copy(c.downPos).lerp(_v.set(c.pos.x, c.pos.y + 0.85, c.pos.z), k);
        } else {
          _p.copy(c.downPos);
          _q.copy(c.downQuat);
          if (c.state === 'vanish') scale = Math.max(0.001, 1 - c.stateTime);
        }
        _root.compose(_p, _q, _s.set(scale, scale, scale)).multiply(_offDown);
        legA = 0.25;
        armA = -2.2;
        armZ = 0.5;
        _s.set(1, 1, 1);
        break;
      }
      default: {
        _q.setFromAxisAngle(_up, c.yaw);
        _root.compose(c.pos, _q, _s);
        if (c.state === 'walk' || c.state === 'flee') {
          const k = c.state === 'flee' ? 1.0 : 0.55;
          legA = Math.sin(c.phase) * k;
          armA = c.state === 'flee' ? -2.6 + Math.sin(c.phase * 1.7) * 0.5 : -Math.sin(c.phase) * k * 0.8;
          armZ = c.state === 'flee' ? 0.35 : 0.08;
        } else if (c.state === 'trapped') {
          armA = -2.8 + Math.sin(c.phase) * 0.4; // waving for help
          armZ = 0.3 + Math.sin(c.phase * 0.5) * 0.2;
        } else if (c.state === 'carried') {
          legA = 0.9;
          armA = -1.2;
        }
      }
    }
    _local.makeTranslation(0, 1.22, 0);
    this.torso.setMatrixAt(i, _m.multiplyMatrices(_root, _local));
    _local.makeTranslation(0, 1.66, 0);
    this.head.setMatrixAt(i, _m.multiplyMatrices(_root, _local));
    _local.makeRotationX(legA).setPosition(-0.11, 0.92, 0);
    this.legs.setMatrixAt(i * 2, _m.multiplyMatrices(_root, _local));
    _local.makeRotationX(-legA).setPosition(0.11, 0.92, 0);
    this.legs.setMatrixAt(i * 2 + 1, _m.multiplyMatrices(_root, _local));
    _local.makeRotationFromEuler(_e.set(armA, 0, -armZ)).setPosition(-0.29, 1.48, 0);
    this.arms.setMatrixAt(i * 2, _m.multiplyMatrices(_root, _local));
    const armB = c.state === 'walk' ? -armA : c.state === 'flee' ? -2.6 - Math.sin(c.phase * 1.7) * 0.5 : armA;
    _local.makeRotationFromEuler(_e.set(armB, 0, armZ)).setPosition(0.29, 1.48, 0);
    this.arms.setMatrixAt(i * 2 + 1, _m.multiplyMatrices(_root, _local));
  }
}

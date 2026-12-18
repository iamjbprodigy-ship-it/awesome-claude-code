import * as THREE from 'three';
import { G, groups } from '../core/Physics.js';
import { createCapsule, toRagdoll, toKinematic } from './bodies.js';
import { makeThug, makeMech, WARDEN_PALETTE, COLOSSUS_PALETTE } from './EnemyModels.js';
import { enemyDamage } from './Projectiles.js';

/**
 * Enemy factions (original):
 *   thug    — "Rift Syndicate" enforcers: energy pistols, take cover, flee when beaten. Ragdoll on big hits.
 *   warden  — armoured security robots: slow, rockets, knockable, wreck becomes a grabbable prop.
 *   boss    — "Colossus" 8 m mech: stomps, sweeping eye-beam that cuts buildings, missile barrages,
 *             smashes buildings in its way.
 * FSM: patrol -> alert -> attack -> (cover | flee) -> down/getup -> dead.
 */
const STATS = {
  thug: { health: 160, speed: 4.6, walk: 1.6, perception: 48, halfHeight: 0.5, radius: 0.35, mass: 80, xp: 15 },
  warden: { health: 1400, speed: 3.0, walk: 1.4, perception: 65, halfHeight: 0.75, radius: 0.6, mass: 450, xp: 40 },
  boss: { health: 30000, speed: 3.2, walk: 2.0, perception: 400, halfHeight: 2.4, radius: 1.8, mass: 40000, xp: 500 },
};
const MOVE_FILTER = G.STATIC | G.DEBRIS | G.PROP | G.HERO;
const LOS_FILTER = G.STATIC | G.DEBRIS | G.PROP | G.HERO;
const BOSS_SCALE = 3.2;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _off = new THREE.Vector3();

let ENEMY_ID = 0;

class Enemy {
  constructor(sys, type, pos, opts = {}) {
    const game = sys.game;
    this.sys = sys;
    this.game = game;
    this.id = ++ENEMY_ID;
    this.kind = type;
    this.isEnemy = true;
    this.stats = STATS[type];
    this.health = this.maxHealth = this.stats.health * (opts.healthMul ?? 1);
    this.alive = true;
    this.state = 'patrol';
    this.stateTime = 0;
    this.pos = pos.clone();
    this.anchor = pos.clone();
    this.vel = new THREE.Vector3();
    this.vy = 0;
    this.yaw = Math.random() * Math.PI * 2;
    this.goal = pos.clone();
    this.lastSeen = new THREE.Vector3();
    this.hasLOS = false;
    this.noLOS = 0;
    this.percT = Math.random() * 0.3;
    this.fireT = 1 + Math.random() * 1.5;
    this.burst = 0;
    this.burstT = 0;
    this.usedCover = false;
    this.cover = null;
    this.ragdoll = false;
    this.grabbed = false;
    this.mission = opts.mission ?? null;
    this.acc = 0;
    this.flinch = 0;
    this.removed = false;
    this.downQuat = new THREE.Quaternion();
    this.downPos = new THREE.Vector3();
    const st = this.stats;
    this.capsuleCenter = st.halfHeight + st.radius;
    this.userData = { type: 'npc', npc: this };
    const { body, collider } = createCapsule(game, pos.x, pos.y, pos.z, st.halfHeight, st.radius, this.userData, st.mass, type === 'thug' ? 3000 : 1e9);
    this.body = body;
    this.collider = collider;
    this.position = new THREE.Vector3(pos.x, pos.y + this.capsuleCenter * 1.3, pos.z); // chest (target point)
    const self = this;
    this.target = {
      position: this.position,
      hit: (power, dir, o) => self.hit(power, dir, o),
      get alive() {
        return self.alive;
      },
      kind: type,
      npc: this,
    };
    this.hit = this.hit.bind(this);
  }

  get feet() {
    return this.pos;
  }

  /** Move with the shared character controller. dirx/dirz unit-ish, speed m/s. */
  move(dt, dirx, dirz, speed) {
    const cc = this.sys.ccFor(this.kind);
    this.vy = Math.max(this.vy - 9.81 * 2 * dt, -30);
    _v.set(dirx * speed * dt, this.vy * dt, dirz * speed * dt);
    cc.computeColliderMovement(this.collider, _v, undefined, groups(G.NPC, MOVE_FILTER));
    const m = cc.computedMovement();
    if (cc.computedGrounded()) this.vy = 0;
    this.pos.x += m.x;
    this.pos.y += m.y;
    this.pos.z += m.z;
    this.vel.set(m.x / dt, m.y / dt, m.z / dt);
    this.body.setNextKinematicTranslation({ x: this.pos.x, y: this.pos.y + this.capsuleCenter, z: this.pos.z });
    if (this.pos.y < -40) {
      this.alive = false;
      this.remove();
    }
  }

  face(x, z, dt, rate = 8) {
    const ty = Math.atan2(x - this.pos.x, z - this.pos.z);
    let dy = ty - this.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    this.yaw += dy * Math.min(1, dt * rate);
    return Math.abs(dy);
  }

  setState(s) {
    this.state = s;
    this.stateTime = 0;
  }

  eye(out) {
    return out.set(this.pos.x, this.pos.y + this.capsuleCenter * 1.6, this.pos.z);
  }

  perceive(dt) {
    const hero = this.game.hero;
    this.percT -= dt;
    if (this.percT > 0) return;
    this.percT = 0.25;
    this.hasLOS = false;
    if (!hero || !hero.alive) return;
    hero.chest(_v2);
    const dist = _v2.distanceTo(this.pos);
    if (dist > this.stats.perception) return;
    this.eye(_v);
    _d.copy(_v2).sub(_v);
    const len = _d.length();
    _d.multiplyScalar(1 / len);
    const hit = this.game.physics.raycast(_v, _d, len + 1, LOS_FILTER, this.body);
    this.hasLOS = !hit || hit.userData?.type === 'hero';
    if (this.hasLOS) this.lastSeen.copy(hero.position);
  }

  /** Damage entry point (also used by findTargets().hit). */
  hit(power, dir, opts = {}) {
    if (!this.alive || power <= 0) return;
    const dmg = this.scaleDamage(power, opts);
    this.health -= dmg;
    this.flinch = 0.25;
    if (this.state === 'patrol') this.setState('alert');
    if (this.game.hero) this.lastSeen.copy(this.game.hero.position);
    this.sys.mgr.onEnemyHit?.(this, dmg);
    if (this.health <= 0) this.kill(opts.source !== 'enemy', power, dir);
    else this.react(power, dir);
  }

  scaleDamage(power) {
    return power;
  }

  react() {}

  kill(byHero = true) {
    if (!this.alive) return;
    this.alive = false;
    this.health = 0;
    this.setState('dead');
    this.game.events.emit('npc:killed', { npc: this, byHero, kind: this.kind, xp: this.stats.xp });
  }

  knock(dir, power) {
    _d.copy(dir ?? _up);
    _d.y = Math.max(_d.y, 0) + 0.4;
    _d.normalize();
    const J = Math.min(power * 1.6, this.stats.mass * 25);
    toRagdoll(this.game, this, _d.x * J, _d.y * J, _d.z * J, 0.5);
    if (this.state !== 'dead') this.setState('down');
  }

  /** Read ragdoll body back into pos; return true when settled. */
  ragdollSettle() {
    const t = this.body.translation();
    this.pos.set(t.x, t.y - this.capsuleCenter, t.z);
    if (t.y < -40) {
      this.remove();
      return false;
    }
    const lv = this.body.linvel();
    return lv.x * lv.x + lv.y * lv.y + lv.z * lv.z < 0.6;
  }

  standUp() {
    const t = this.body.translation();
    const r = this.body.rotation();
    this.downQuat.set(r.x, r.y, r.z, r.w);
    this.downPos.set(t.x, t.y, t.z);
    const gy = this.sys.nav.groundY(t.x, t.z, t.y + 2);
    this.pos.set(t.x, gy, t.z);
    toKinematic(this.game, this, t.x, gy, t.z);
    this.vy = 0;
    this.setState('getup');
  }

  /** Model transform from ragdoll body / get-up blend; returns true if handled. */
  poseFromBody(group, scale = 1) {
    if (this.ragdoll || this.grabbed) {
      const t = this.body.translation();
      const r = this.body.rotation();
      _q.set(r.x, r.y, r.z, r.w);
      _off.set(0, -this.capsuleCenter, 0).applyQuaternion(_q);
      group.position.set(t.x + _off.x, t.y + _off.y, t.z + _off.z);
      group.quaternion.copy(_q);
      return true;
    }
    if (this.state === 'getup') {
      const k = Math.min(this.stateTime / 0.8, 1);
      _q2.setFromAxisAngle(_up, this.yaw);
      _q.copy(this.downQuat).slerp(_q2, k * k);
      _off.set(0, -this.capsuleCenter, 0).applyQuaternion(_q);
      group.position.copy(this.downPos).add(_off).lerp(this.pos, k);
      group.quaternion.copy(_q);
      return true;
    }
    group.position.copy(this.pos);
    _q.setFromAxisAngle(_up, this.yaw);
    group.quaternion.copy(_q);
    return false;
  }

  /** Deferred: actual removal happens in Enemies.update after this NPC's tick. */
  remove() {
    if (this.removed) return;
    this.pendingRemove = true;
    this.alive = false;
  }

  _doRemove() {
    if (this.removed) return;
    this.removed = true;
    this.alive = false;
    if (this.physEntry) this.game.physics.tracked.delete(this.physEntry);
    this.game.physics.removeBody(this.body);
    this.disposeModel();
  }

  disposeModel() {}

  /** Shared AI: wander near anchor. */
  patrol(dt) {
    _v.set(this.goal.x - this.pos.x, 0, this.goal.z - this.pos.z);
    const d = _v.length();
    if (d < 1 || this.stateTime > 8) {
      this.goal.set(this.anchor.x + (Math.random() - 0.5) * 16, this.anchor.y, this.anchor.z + (Math.random() - 0.5) * 16);
      this.stateTime = 0;
      this.move(dt, 0, 0, 0);
      return 0;
    }
    _v.multiplyScalar(1 / d);
    this.face(this.goal.x, this.goal.z, dt, 4);
    this.move(dt, _v.x, _v.z, this.stats.walk);
    return this.stats.walk;
  }
}

// ============================================================================= Thug
class Thug extends Enemy {
  constructor(sys, pos, opts) {
    super(sys, 'thug', pos, opts);
    this.model = sys.takeThugModel();
    this.model.group.visible = true;
    this.model.group.scale.setScalar(1);
    this.model.group.position.copy(pos);
    this.fade = 1;
  }

  scaleDamage(power) {
    return power;
  }

  react(power, dir) {
    if (power > 110 || this.ragdoll) this.knock(dir, power);
    else if (this.health < this.maxHealth * 0.5 && !this.usedCover) this.setState('cover');
  }

  kill(byHero, power = 200, dir) {
    if (!this.alive) return;
    super.kill(byHero);
    if (!this.ragdoll) this.knock(dir ?? _d.set(Math.random() - 0.5, 0.5, Math.random() - 0.5), Math.max(power, 120));
  }

  update(dt) {
    const hero = this.game.hero;
    this.stateTime += dt;
    this.flinch -= dt;
    let speed = 0;
    let aiming = false;
    if (this.state !== 'dead' && this.state !== 'down' && this.state !== 'getup') this.perceive(dt);
    switch (this.state) {
      case 'patrol':
        speed = this.patrol(dt);
        if (this.hasLOS) this.setState('alert');
        break;
      case 'alert':
        this.move(dt, 0, 0, 0);
        this.face(this.lastSeen.x, this.lastSeen.z, dt);
        if (this.stateTime > 0.5) this.setState('attack');
        break;
      case 'attack': {
        if (!hero || !hero.alive) {
          this.setState('patrol');
          break;
        }
        const hp = hero.position;
        const dx = hp.x - this.pos.x, dz = hp.z - this.pos.z;
        const dist = Math.hypot(dx, dz);
        this.noLOS = this.hasLOS ? 0 : this.noLOS + dt;
        let mx = 0, mz = 0, sp = 0;
        if (dist < 2.2) {
          // melee
          if (this.fireT <= 0) {
            hero.takeDamage(25, { direction: _d.set(dx, 0.2, dz).normalize(), kind: 'blunt', source: 'enemy' });
            this.fireT = 1.1;
            this.model.pose = 'punch';
            this.game.audio?.play?.('punch', { position: this.pos, volume: 0.5 });
          }
        } else if (dist > 22 || this.noLOS > 1.5) {
          mx = dx / dist; mz = dz / dist; sp = this.stats.speed;
        } else if (dist < 8) {
          mx = -dx / dist; mz = -dz / dist; sp = 2.5;
        } else {
          // strafe
          const s = Math.sin(this.id * 7.3 + this.game.time * 0.6) > 0 ? 1 : -1;
          mx = (-dz / dist) * s; mz = (dx / dist) * s; sp = 1.8;
        }
        this.face(hp.x, hp.z, dt, 10);
        this.move(dt, mx, mz, sp);
        speed = sp;
        aiming = this.hasLOS && dist < 45;
        if (aiming) this.shoot(dt);
        if (this.health < this.maxHealth * 0.25 && Math.random() < dt * 0.3) this.setState('flee');
        break;
      }
      case 'cover': {
        if (!this.cover) {
          this.usedCover = true;
          this.cover = this.findCover();
          if (!this.cover) {
            this.setState('attack');
            break;
          }
        }
        _v.set(this.cover.x - this.pos.x, 0, this.cover.z - this.pos.z);
        const d = _v.length();
        if (d > 0.8 && this.stateTime < 5) {
          _v.multiplyScalar(1 / d);
          this.face(this.cover.x, this.cover.z, dt);
          this.move(dt, _v.x, _v.z, this.stats.speed);
          speed = this.stats.speed;
        } else {
          this.move(dt, 0, 0, 0);
          if (hero) this.face(hero.position.x, hero.position.z, dt, 4);
          if (this.stateTime > 4.5) {
            this.cover = null;
            this.setState('attack');
          }
        }
        break;
      }
      case 'flee': {
        const hp = hero ? hero.position : this.anchor;
        _v.set(this.pos.x - hp.x, 0, this.pos.z - hp.z).normalize();
        this.face(this.pos.x + _v.x, this.pos.z + _v.z, dt);
        this.move(dt, _v.x, _v.z, this.stats.speed * 1.1);
        speed = this.stats.speed;
        if (this.stateTime > 5) this.setState('attack');
        break;
      }
      case 'down':
        if (this.grabbed) break;
        if (this.stateTime > 1.8 && this.ragdollSettle()) this.standUp();
        break;
      case 'getup':
        if (this.stateTime > 0.8) this.setState('attack');
        break;
      case 'dead':
        if (this.ragdoll) this.ragdollSettle();
        if (this.stateTime > 5) {
          this.fade -= dt * 1.5;
          this.model.group.scale.setScalar(Math.max(this.fade, 0.01));
          if (this.fade <= 0) this.remove();
        }
        break;
    }
    if (this.pendingRemove) return;
    // render
    const g = this.model.group;
    const ragdolled = this.poseFromBody(g);
    if (aiming) this.model.pose = 'punch';
    this.model.animate(dt, { speed, grounded: !ragdolled, flying: false });
    this.position.set(this.pos.x, this.pos.y + 1.2, this.pos.z);
    if (this.ragdoll) {
      const t = this.body.translation();
      this.position.set(t.x, t.y, t.z);
    }
  }

  shoot(dt) {
    this.fireT -= dt;
    if (this.burst > 0) {
      this.burstT -= dt;
      if (this.burstT <= 0) {
        this.burst--;
        this.burstT = 0.14;
        this.fireBolt();
      }
    } else if (this.fireT <= 0) {
      this.burst = 3;
      this.burstT = 0;
      this.fireT = 1.6 + Math.random() * 1.2;
    }
  }

  fireBolt() {
    const hero = this.game.hero;
    if (!hero) return;
    const from = _v.set(Math.sin(this.yaw) * 0.6 + this.pos.x, this.pos.y + 1.35, Math.cos(this.yaw) * 0.6 + this.pos.z);
    hero.chest(_v2);
    const dist = from.distanceTo(_v2);
    const spread = 0.6 + dist * 0.035 + (hero.velocity.length() > 10 ? 1.2 : 0);
    _v2.x += (Math.random() - 0.5) * spread;
    _v2.y += (Math.random() - 0.5) * spread;
    _v2.z += (Math.random() - 0.5) * spread;
    _d.copy(_v2).sub(from).normalize();
    const hit = this.game.physics.raycast(from, _d, 90, LOS_FILTER, this.body);
    const end = hit ? hit.point : _v2.copy(from).addScaledVector(_d, 90);
    this.sys.proj.tracer(from, end, 0xff3355, 0.05, 0.08);
    if (hit?.userData?.type === 'hero') hero.takeDamage(9, { direction: _d.clone(), kind: 'energy', source: 'enemy' });
    else if (hit) this.game.fx?.burst?.(hit.point, { count: 4, color: 0xff5577, speed: 3, life: 0.25, size: 0.25 });
    this.game.audio?.play?.('zap', { position: from, volume: 0.35, pitch: 1.4 });
  }

  /** Find a point behind static geometry that blocks LOS to the hero. */
  findCover() {
    const hero = this.game.hero;
    if (!hero) return null;
    const phys = this.game.physics;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.random() * 0.4;
      _d.set(Math.sin(a), 0, Math.cos(a));
      _v.set(this.pos.x, this.pos.y + 1, this.pos.z);
      const hit = phys.raycast(_v, _d, 16, G.STATIC | G.PROP | G.DEBRIS, this.body);
      if (!hit || hit.distance < 1.5) continue;
      const cx = hit.point.x - _d.x * 0.9, cz = hit.point.z - _d.z * 0.9;
      // blocked from hero?
      _v.set(cx, this.pos.y + 1.1, cz);
      hero.chest(_v2);
      const dir = _v2.sub(_v);
      const len = dir.length();
      dir.multiplyScalar(1 / len);
      const h2 = phys.raycast(_v, dir, len, G.STATIC | G.PROP | G.DEBRIS);
      if (h2 && h2.distance < len - 1) return new THREE.Vector3(cx, this.pos.y, cz);
    }
    return null;
  }

  disposeModel() {
    this.model.group.visible = false;
    this.sys.returnThugModel(this.model);
  }
}

// ============================================================================= Warden
class Warden extends Enemy {
  constructor(sys, pos, opts) {
    super(sys, 'warden', pos, opts);
    this.model = makeMech(WARDEN_PALETTE, false);
    this.game.scene.add(this.model.group);
    this.fireT = 2 + Math.random() * 2;
    this.wreckT = 0;
    this.exploded = false;
  }

  scaleDamage(power, opts) {
    const k = opts.kind === 'electric' ? 1.6 : opts.kind === 'ice' ? 0.6 : 0.85;
    return power * k;
  }

  react(power, dir) {
    if (power > 1500 || this.ragdoll) this.knock(dir, power);
  }

  kill(byHero, power = 1000, dir) {
    if (!this.alive) return;
    super.kill(byHero);
    this.knock(dir ?? _d.set(0, 1, 0), Math.max(power, 800));
    // wreck becomes a grabbable prop
    this.userData.type = 'prop';
    this.userData.kind = 'robot';
    this.userData.grabbable = true;
    this.model.parts.eye.visible = false;
  }

  update(dt) {
    const hero = this.game.hero;
    this.stateTime += dt;
    let speed = 0;
    let aim = 0;
    if (this.state !== 'dead' && this.state !== 'down' && this.state !== 'getup') this.perceive(dt);
    switch (this.state) {
      case 'patrol':
        speed = this.patrol(dt);
        if (this.hasLOS) this.setState('alert');
        break;
      case 'alert':
        this.move(dt, 0, 0, 0);
        this.face(this.lastSeen.x, this.lastSeen.z, dt, 3);
        if (this.stateTime > 0.8) this.setState('attack');
        break;
      case 'attack': {
        if (!hero || !hero.alive) {
          this.setState('patrol');
          break;
        }
        const hp = hero.position;
        const dx = hp.x - this.pos.x, dz = hp.z - this.pos.z;
        const dist = Math.hypot(dx, dz);
        this.noLOS = this.hasLOS ? 0 : this.noLOS + dt;
        let sp = 0;
        if (dist > 26 || this.noLOS > 2) sp = this.stats.speed;
        this.face(hp.x, hp.z, dt, 3);
        this.move(dt, sp ? dx / dist : 0, sp ? dz / dist : 0, sp);
        speed = sp;
        this.fireT -= dt;
        if (this.hasLOS) {
          aim = Math.min(1, aim + 1);
          if (this.fireT <= 0) {
            this.fireT = 3 + Math.random() * 1.5;
            this.model.muzzle(_v);
            hero.chest(_v2);
            _d.copy(_v2).sub(_v).normalize();
            _d.y += 0.08;
            this.sys.proj.rocket(_v, _d, { owner: this.body, speed: 30, power: 450, radius: 4, homing: 1.4, target: hero.position, heroDamage: 70 });
          }
        }
        // stomp if hero is close
        if (dist < 2.8 && this.fireT < 2) {
          enemyDamage(this.game, this.pos.clone().setY(this.pos.y + 0.3), 4, 300, 50, 'impact');
          this.game.fx?.shockwave?.(this.pos, 5, 0xaaddff, 0.4);
          this.fireT = 3;
        }
        break;
      }
      case 'down':
        if (this.grabbed) break;
        if (this.stateTime > 2.4 && this.ragdollSettle()) this.standUp();
        break;
      case 'getup':
        if (this.stateTime > 0.8) this.setState('attack');
        break;
      case 'dead':
        if (this.ragdoll && !this.grabbed) this.ragdollSettle();
        this.wreckT += dt;
        if (!this.exploded && this.wreckT > 1.0) {
          this.exploded = true;
          this.sys.queueExplosion(this.position.clone(), 3.5, 350, 30);
        }
        if (this.wreckT > 18 && !this.grabbed) this.remove();
        break;
    }
    if (this.pendingRemove) return;
    const g = this.model.group;
    this.poseFromBody(g);
    this.model.animate(dt, speed, { aim: this.hasLOS && this.state === 'attack' ? 1 : 0 });
    this.position.set(this.pos.x, this.pos.y + 1.6, this.pos.z);
    if (this.ragdoll) {
      const t = this.body.translation();
      this.position.set(t.x, t.y, t.z);
    }
  }

  disposeModel() {
    this.game.scene.remove(this.model.group);
  }
}

// ============================================================================= Boss
class Colossus extends Enemy {
  constructor(sys, pos, opts) {
    super(sys, 'boss', pos, opts);
    this.displayName = 'COLOSSUS';
    this.model = makeMech(COLOSSUS_PALETTE, true);
    this.model.parts.root.scale.setScalar(BOSS_SCALE);
    this.game.scene.add(this.model.group);
    this.attack = null;
    this.attackT = 0;
    this.cool = { stomp: 0, beam: 4, missiles: 7, smash: 0 };
    this.beam = this.game.fx?.beam?.(0xff2266, 0.5) ?? null;
    this.beamTick = 0;
    this.sweep = 0;
    this.deathT = 0;
    this.stepT = 0;
    this.enraged = false;
    this.lastStepPhase = 0;
  }

  scaleDamage(power) {
    return Math.min(power * 0.5, 4000);
  }

  react(power) {
    if (power > 6000) this.flinch = 0.6;
    if (!this.enraged && this.health < this.maxHealth * 0.5) {
      this.enraged = true;
      this.game.ui?.toast?.('COLOSSUS is enraged!');
      this.game.audio?.play?.('roar', { position: this.pos, volume: 1 });
    }
  }

  kill(byHero) {
    if (!this.alive) return;
    super.kill(byHero);
    if (this.beam) this.beam.visible = false;
  }

  update(dt) {
    const hero = this.game.hero;
    const game = this.game;
    this.stateTime += dt;
    this.flinch -= dt;
    for (const k in this.cool) this.cool[k] -= dt;
    let speed = 0;
    const anim = { scale: BOSS_SCALE, aim: 0, aimL: 0, raise: 0, stomp: 0 };
    if (this.state === 'dead') {
      this.deathT += dt;
      this.model.group.position.y = this.pos.y - Math.min(this.deathT, 3) * 0.6;
      this.model.group.rotation.z = Math.min(this.deathT * 0.2, 0.5);
      if (Math.random() < dt * 6) {
        _v.set(this.pos.x + (Math.random() - 0.5) * 5, this.pos.y + 2 + Math.random() * 6, this.pos.z + (Math.random() - 0.5) * 5);
        game.fx?.burst?.(_v, { count: 16, color: 0xff7733, speed: 8, life: 0.5, size: 0.8 });
        game.audio?.play?.('explosion', { position: _v, volume: 0.6 });
      }
      if (this.deathT > 3) {
        this.sys.queueExplosion(this.pos.clone().setY(this.pos.y + 3), 12, 6000, 120);
        game.fx?.shake?.(1.2, 0.8);
        this.remove();
      }
      return;
    }
    this.perceive(dt);
    if (!hero || !hero.alive) {
      speed = this.patrol(dt);
    } else {
      const hp = hero.position;
      const dx = hp.x - this.pos.x, dz = hp.z - this.pos.z;
      const dist = Math.hypot(dx, dz);
      if (this.attack) {
        this.attackT += dt;
        this.move(dt, 0, 0, 0);
        this.runAttack(dt, anim, dist);
      } else {
        // choose attack
        const rage = this.enraged ? 0.6 : 1;
        if (dist < 14 && this.cool.stomp <= 0) this.startAttack('stomp', 3.5 * rage);
        else if (dist < 140 && this.cool.beam <= 0 && this.hasLOS) this.startAttack('beam', 9 * rage);
        else if (dist < 160 && this.cool.missiles <= 0) this.startAttack('missiles', 11 * rage);
        else {
          // walk toward hero, smashing buildings in the way
          this.face(hp.x, hp.z, dt, 1.2);
          const sp = dist > 10 ? this.stats.speed * (this.enraged ? 1.4 : 1) : 0;
          if (sp > 0 && this.cool.smash <= 0) this.trySmash(anim);
          this.move(dt, Math.sin(this.yaw) * (sp ? 1 : 0), Math.cos(this.yaw) * (sp ? 1 : 0), sp);
          speed = sp;
        }
      }
    }
    // footstep shakes
    this.stepT += dt * (1.5 + speed * 1.6) / BOSS_SCALE;
    if (speed > 0 && Math.floor(this.stepT / Math.PI) !== this.lastStepPhase) {
      this.lastStepPhase = Math.floor(this.stepT / Math.PI);
      const h = hero?.position;
      const d = h ? h.distanceTo(this.pos) : 999;
      if (d < 80) game.fx?.shake?.(0.35 * (1 - d / 80), 0.2);
      game.fx?.dust?.(this.pos, 4, 3);
      game.audio?.play?.('land_heavy', { position: this.pos, volume: 0.7 });
    }
    this.model.group.position.copy(this.pos);
    this.model.group.quaternion.setFromAxisAngle(_up, this.yaw);
    this.model.animate(dt, speed, anim);
    this.position.set(this.pos.x, this.pos.y + 1.7 * BOSS_SCALE, this.pos.z); // chest core
  }

  startAttack(name, cool) {
    this.attack = name;
    this.attackT = 0;
    this.cool[name] = cool;
    this.burst = 0;
    if (name === 'beam') this.sweep = Math.random() < 0.5 ? -1 : 1;
    if (name === 'beam') this.game.audio?.play?.('beam', { position: this.pos, volume: 0.8 });
  }

  runAttack(dt, anim, dist) {
    const game = this.game;
    const hero = game.hero;
    const hp = hero.position;
    if (this.attack === 'stomp') {
      this.face(hp.x, hp.z, dt, 2);
      anim.stomp = Math.min(this.attackT / 0.8, 1);
      if (this.attackT > 0.8 && this.burst === 0) {
        this.burst = 1;
        _v.set(this.pos.x + Math.sin(this.yaw) * 2.5, this.pos.y + 0.5, this.pos.z + Math.cos(this.yaw) * 2.5);
        enemyDamage(game, _v.clone(), 15, 5000, 220, 'impact', { impulse: 20000 });
        game.fx?.shockwave?.(_v, 20, 0xc03bff, 0.7);
        game.fx?.dust?.(_v, 10, 10);
        game.fx?.shake?.(1, 0.5);
        game.audio?.play?.('smash', { position: _v, volume: 1 });
      }
      if (this.attackT > 1.4) this.attack = null;
    } else if (this.attack === 'beam') {
      const dur = 2.6;
      anim.aim = 0;
      this.face(hp.x, hp.z, dt, 1.5);
      if (this.attackT < 0.6) {
        // charge
        this.model.parts.eye.scale.setScalar(1 + this.attackT * 2);
      } else if (this.attackT < 0.6 + dur) {
        const k = (this.attackT - 0.6) / dur; // 0..1
        this.model.eyePos(_v);
        // sweep across the hero position
        const side = (k - 0.5) * 2 * this.sweep * 22;
        _d.set(hp.x - _v.x, hp.y + 1 - _v.y, hp.z - _v.z).normalize();
        _v2.set(-_d.z, 0, _d.x).normalize();
        const aim = _v2.multiplyScalar(side).add(hp).setY(hp.y + 0.5);
        _d.copy(aim).sub(_v).normalize();
        const hit = game.physics.raycast(_v, _d, 170, G.STATIC | G.DEBRIS | G.PROP | G.HERO | G.NPC, this.body);
        const end = hit ? hit.point : aim.copy(_v).addScaledVector(_d, 170);
        if (this.beam) {
          this.beam.visible = true;
          this.beam.set(_v, end, 0.45);
        }
        this.beamTick -= dt;
        if (this.beamTick <= 0 && hit) {
          this.beamTick = 0.1;
          enemyDamage(game, hit.point.clone(), 2.5, 1400, 35, 'energy', { impulse: 600 });
          game.fx?.burst?.(hit.point, { count: 6, color: 0xff66aa, speed: 6, life: 0.4, size: 0.5 });
        }
      } else {
        if (this.beam) this.beam.visible = false;
        this.model.parts.eye.scale.setScalar(1);
        this.attack = null;
      }
    } else if (this.attack === 'missiles') {
      anim.raise = 0.3;
      this.face(hp.x, hp.z, dt, 2);
      this.burstT = (this.burstT ?? 0) - dt;
      if (this.attackT > 0.5 && this.burst < (this.enraged ? 10 : 6) && this.burstT <= 0) {
        this.burstT = 0.15;
        const pod = this.burst % 2 ? this.model.parts.pod2 : this.model.parts.pod;
        (pod ?? this.model.parts.pod).getWorldPosition(_v);
        _d.set((Math.random() - 0.5) * 0.6, 1, (Math.random() - 0.5) * 0.6).normalize();
        this.sys.proj.rocket(_v, _d, { owner: this.body, speed: 26, power: 900, radius: 5, homing: 2.2, target: hero.position, heroDamage: 80, life: 6 });
        this.burst++;
      }
      if (this.attackT > 2.5) this.attack = null;
    }
  }

  /** If a building is in the way, punch through it. */
  trySmash(anim) {
    this.cool.smash = 0.7;
    _v.set(this.pos.x, this.pos.y + 4.5, this.pos.z);
    _d.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    const hit = this.game.physics.raycast(_v, _d, 8, G.STATIC | G.DEBRIS, this.body);
    if (hit && hit.userData?.type !== 'ground') {
      anim.raise = 1;
      enemyDamage(this.game, hit.point.clone(), 8, 30000, 120, 'impact');
      this.game.fx?.dust?.(hit.point, 8, 10);
      this.game.fx?.shake?.(0.6, 0.4);
      this.game.audio?.play?.('smash', { position: hit.point, volume: 1 });
      this.cool.smash = 1.6;
    }
  }

  _doRemove() {
    if (this.beam) {
      this.beam.dispose?.();
      this.beam = null;
    }
    super._doRemove();
  }

  disposeModel() {
    this.game.scene.remove(this.model.group);
  }
}

// ============================================================================= system
export class Enemies {
  constructor(game, manager) {
    this.game = game;
    this.mgr = manager;
    this.nav = manager.nav;
    this.proj = manager.proj;
    this.list = [];
    this.thugPool = [];
    this.explosions = [];
    this.frame = 0;
    this.ccs = {};
  }

  ccFor(kind) {
    if (this.ccs[kind]) return this.ccs[kind];
    const world = this.game.physics.world;
    const cc = world.createCharacterController(0.05);
    cc.setUp({ x: 0, y: 1, z: 0 });
    cc.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
    const s = kind === 'boss' ? BOSS_SCALE : 1;
    cc.enableAutostep(0.5 * s, 0.2, true);
    cc.enableSnapToGround(0.5 * s);
    cc.setApplyImpulsesToDynamicBodies(true);
    cc.setCharacterMass(STATS[kind].mass);
    this.ccs[kind] = cc;
    return cc;
  }

  takeThugModel() {
    const m = this.thugPool.pop() ?? makeThug();
    if (!m.group.parent) this.game.scene.add(m.group);
    m.group.rotation.set(0, 0, 0);
    return m;
  }

  returnThugModel(m) {
    m.group.visible = false;
    this.thugPool.push(m);
  }

  /** Spawn an enemy of `type` ('thug'|'warden'|'boss') with feet at pos. */
  spawn(type, pos, opts = {}) {
    const p = pos.clone();
    p.y = this.nav.groundY(p.x, p.z, p.y + 30);
    const Cls = type === 'warden' ? Warden : type === 'boss' ? Colossus : Thug;
    const e = new Cls(this, p, opts);
    this.list.push(e);
    this.mgr.markDirty();
    return e;
  }

  queueExplosion(center, radius, power, heroDamage) {
    this.explosions.push({ center, radius, power, heroDamage });
  }

  damageSphere(info) {
    if (info.source === 'enemy') return; // no friendly fire
    const { center, radius, power } = info;
    for (const e of this.list) {
      if (!e.alive) continue;
      const p = e.ragdoll ? e.body.translation() : null;
      const cx = p ? p.x : e.pos.x, cz = p ? p.z : e.pos.z;
      const cy = p ? p.y : e.pos.y + e.capsuleCenter;
      // distance to capsule segment
      const hh = e.stats.halfHeight;
      const dy = Math.max(Math.abs(center.y - cy) - hh, 0);
      const d = Math.max(Math.hypot(center.x - cx, center.z - cz, dy) - e.stats.radius, 0);
      if (d > radius) continue;
      const f = power * (1 - (d / Math.max(radius, 0.01)) * 0.8);
      _d.set(cx - center.x, 0, cz - center.z);
      if (_d.lengthSq() < 1e-4) _d.set(0, 1, 0);
      _d.normalize();
      if (info.direction) _d.lerp(_v.copy(info.direction).normalize(), 0.6).normalize();
      e.hit(f, _d.clone(), info);
    }
  }

  onImpact(e, force, other) {
    const lv = other?.linvel?.();
    if (!lv || !e.alive) return;
    const sp = Math.hypot(lv.x, lv.y, lv.z);
    const m = Math.min(other.mass?.() ?? 200, 5000);
    const power = (m * sp * sp) / 2000;
    if (power > 60) e.hit(power, _d.set(lv.x, lv.y, lv.z).normalize().clone(), { kind: 'impact' });
  }

  update(dt, focus) {
    this.frame++;
    if (this.explosions.length) {
      const list = this.explosions.splice(0);
      for (const x of list) {
        enemyDamage(this.game, x.center, x.radius, x.power, x.heroDamage, 'explosive');
        this.game.fx?.burst?.(x.center, { count: 30, color: 0xffaa44, speed: 12, life: 0.7, size: 0.8 });
        this.game.fx?.flash?.(x.center, 0xffaa55, 60, 30, 0.3);
        this.game.fx?.shockwave?.(x.center, x.radius * 1.8, 0xffcc88, 0.5);
        this.game.audio?.play?.('explosion', { position: x.center, volume: 1 });
      }
    }
    let removed = false;
    for (const e of this.list) {
      if (e.removed) {
        removed = true;
        continue;
      }
      const d2 = e.pos.distanceToSquared(focus);
      // despawn ambient enemies far away
      if (!e.mission && d2 > 260 * 260) {
        e._doRemove();
        removed = true;
        continue;
      }
      e.acc += dt;
      if (e.kind !== 'boss' && d2 > 120 * 120 && (this.frame + e.id) % 4 !== 0) continue;
      const step = e.acc;
      e.acc = 0;
      if (e.grabbed) this.mgr.updateHeld(e);
      let k = 1;
      if (e.alive && (e.frozen > 0 || e.slowT > 0 || e.burnT > 0)) k = this.mgr.statusTick(e, step);
      if (!e.pendingRemove && k > 0) e.update(step * k);
      if (e.pendingRemove) {
        e._doRemove();
        removed = true;
        continue;
      }
      if (e.model?.group) e.model.group.visible = d2 < 220 * 220 || e.kind === 'boss';
    }
    if (removed) {
      this.list = this.list.filter((e) => !e.removed);
      this.mgr.markDirty();
    }
  }

  get boss() {
    return this.list.find((e) => e.kind === 'boss' && e.alive) ?? null;
  }
}

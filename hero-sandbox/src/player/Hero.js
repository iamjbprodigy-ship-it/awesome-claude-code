import * as THREE from 'three';
import { G, GRAVITY, groups } from '../core/Physics.js';
import { HeroModel } from './HeroModel.js';
import { skinHero } from './HeroSkin.js';

/**
 * Player-controlled hero. Kinematic capsule driven by Rapier's KinematicCharacterController.
 *
 * Public state (read by powers/UI/NPCs):
 *   position (Vector3, feet), velocity (Vector3, m/s), facing (radians yaw of body; model front is local +Z)
 *   grounded, flying, health, energy, alive, scale
 *   stats (from powerSet.stats), powerSet, model, body, collider
 *   abilityState[0..3] = { cooldownLeft, cooldown, active, label, icon }
 *
 * Control hooks for powers:
 *   hero.velocity                   -> set/add directly for dashes, launches, knockback
 *   hero.setFlying(bool)
 *   hero.moveOverride = fn(dt)      -> if set, Hero skips normal locomotion; fn must set hero.velocity
 *   hero.speedMultiplier            -> temporary multiplier (e.g. speedster boost)
 *   hero.invulnerable               -> ignore damage
 *   hero.ghost                      -> collide only with STATIC (no pushing debris), e.g. phasing
 *   hero.forward(out) / hero.aimDir(out) helpers
 *
 * Game feel: ability and jump presses are buffered (input.buffered, ~120 ms) so a press just before a
 * cooldown ends / just before landing still fires; coyote time (hero.coyoteTime, 0.1 s) allows a normal
 * jump shortly after running off a ledge. hero.canJump is true while a ground jump would be accepted.
 */
const _move = new THREE.Vector3();
const _wish = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _wish3 = new THREE.Vector3();

export class Hero {
  constructor(game, PowerSetClass) {
    this.game = game;
    const R = game.R;
    this.powerSet = new PowerSetClass(game, this);
    this.stats = this.powerSet.stats;
    this.scale = this.stats.scale ?? 1;
    this.position = new THREE.Vector3().copy(game.world?.spawnPoint ?? new THREE.Vector3(0, 2, 0));
    this.velocity = new THREE.Vector3();
    this.facing = 0;
    this.grounded = false;
    this.flying = false;
    this.health = this.stats.maxHealth;
    this.energy = this.stats.maxEnergy;
    this.alive = true;
    this.speedMultiplier = 1;
    this.invulnerable = false;
    this.ghost = false;
    this.moveOverride = null;
    this.faceAim = false; // powers set true to keep the body turned toward the camera aim
    this.airTime = 0;
    this.lastHitTime = 0;
    this.coyoteTime = 0.1; // s of jump grace after leaving a ledge
    this._groundGrace = 0;

    // capsule
    this.radius = 0.4 * this.scale;
    this.halfHeight = 0.5 * this.scale;
    const body = game.physics.world.createRigidBody(
      R.RigidBodyDesc.kinematicPositionBased().setTranslation(this.position.x, this.position.y + this.halfHeight + this.radius, this.position.z),
    );
    this.collider = game.physics.world.createCollider(
      R.ColliderDesc.capsule(this.halfHeight, this.radius).setCollisionGroups(groups(G.HERO, G.STATIC | G.DEBRIS | G.PROP | G.NPC)),
      body,
    );
    this.body = body;
    game.physics.byHandle.set(this.collider.handle, { type: 'hero', hero: this });

    const cc = game.physics.world.createCharacterController(0.05);
    cc.setUp({ x: 0, y: 1, z: 0 });
    cc.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
    cc.setMinSlopeSlideAngle((60 * Math.PI) / 180);
    cc.enableAutostep(0.5 * this.scale, 0.2, true);
    cc.enableSnapToGround(0.4);
    cc.setApplyImpulsesToDynamicBodies(true);
    cc.setCharacterMass(this.stats.mass);
    this.cc = cc;

    this.model = this.powerSet.buildModel() ?? new HeroModel();
    this.model.group.scale.setScalar(this.scale);
    game.scene.add(this.model.group);
    // real skinned character on top of the rig (falls back to the procedural body if it can't load)
    this.model.onSkinned = () => this._reskinClones();
    skinHero(this.model, PowerSetClass.id);

    this.abilityState = this.powerSet.abilities.map((a) => ({
      cooldownLeft: 0,
      cooldown: a.cooldown ?? 0,
      active: false,
      label: a.label,
      icon: a.icon,
      energy: a.energy ?? 0,
    }));
  }

  forward(out = new THREE.Vector3()) {
    return out.set(-Math.sin(this.game.cameraRig.yaw), 0, -Math.cos(this.game.cameraRig.yaw));
  }
  aimDir(out = new THREE.Vector3()) {
    return this.game.cameraRig.aimDirection(out);
  }
  /** Chest position in world space. */
  chest(out = new THREE.Vector3()) {
    return out.copy(this.position).setY(this.position.y + 1.3 * this.scale);
  }

  setFlying(v) {
    if (v && !this.stats.canFly) return;
    if (this.flying === v) return;
    this.flying = v;
    if (v) this.velocity.y = Math.max(this.velocity.y, 4);
    this.game.events.emit('hero:fly', { flying: v });
  }

  takeDamage(amount, source = {}) {
    if (!this.alive || this.invulnerable) return;
    amount = this.powerSet.onDamaged(amount, source) * (1 - (this.stats.damageResist ?? 0));
    if (amount <= 0) return;
    this.health -= amount;
    this.lastHitTime = this.game.time;
    if (source.direction) this.velocity.addScaledVector(source.direction, Math.min(amount / 20, 15));
    this.game.events.emit('hero:damaged', { amount, source });
    if (this.health <= 0) {
      this.health = 0;
      this.alive = false;
      this.game.events.emit('hero:died', {});
    }
  }

  /** True while a ground jump would be accepted (grounded, or within coyote time of walking off a ledge). */
  get canJump() {
    return !this.flying && (this.grounded || (this._groundGrace > 0 && this.velocity.y <= 0.5));
  }

  heal(n) {
    this.health = Math.min(this.stats.maxHealth, this.health + n);
  }

  _abilities(dt) {
    const input = this.game.input;
    const names = ['a1', 'a2', 'a3', 'a4'];
    this.powerSet.abilities.forEach((a, i) => {
      const st = this.abilityState[i];
      st.cooldownLeft = Math.max(0, st.cooldownLeft - dt);
      const btn = names[i];
      // buffered: a press up to ~120 ms before the cooldown ends / energy refills still fires
      if (!st.active && input.buffered(btn) && st.cooldownLeft <= 0 && this.energy >= (a.energy ?? 0)) {
        input.consume(btn);
        this.energy -= a.energy ?? 0;
        st.active = true;
        a.onPress?.();
        if (!a.hold) {
          st.active = false;
          st.cooldownLeft = st.cooldown;
        }
      } else if (st.active && a.hold) {
        if (input.down(btn)) {
          a.onHold?.(dt);
        } else {
          st.active = false;
          st.cooldownLeft = st.cooldown;
          a.onRelease?.();
        }
      }
    });
  }

  update(dt) {
    if (!this.alive) {
      this.model.group.rotation.z = Math.min(this.model.group.rotation.z + dt * 3, Math.PI / 2);
      return;
    }
    const input = this.game.input;
    const s = this.stats;
    this.energy = Math.min(s.maxEnergy, this.energy + s.energyRegen * dt);
    if (this.game.time - this.lastHitTime > 5) this.heal(s.maxHealth * 0.04 * dt);

    if (input.pressed('fly') && s.canFly) this.setFlying(!this.flying);
    this._abilities(dt);
    this.powerSet.update(dt);

    if (this.moveOverride) {
      this.moveOverride(dt);
    } else {
      this.forward(_fwd);
      _right.set(-_fwd.z, 0, _fwd.x);
      _wish.set(0, 0, 0).addScaledVector(_fwd, input.move.y).addScaledVector(_right, input.move.x);

      if (this.flying) {
        const boost = input.down('sprint');
        const sp = (boost ? s.flyBoostSpeed : s.flySpeed) * this.speedMultiplier;
        // fly toward camera aim when moving forward
        const aim = this.aimDir(_move);
        const wish3 = _wish3
          .set(0, 0, 0)
          .addScaledVector(aim, input.move.y)
          .addScaledVector(_right, input.move.x);
        wish3.y += input.vertical;
        if (wish3.lengthSq() > 1) wish3.normalize();
        const target = wish3.multiplyScalar(sp);
        const accel = boost ? 3 : 5;
        this.velocity.lerp(target, 1 - Math.exp(-dt * accel));
        if (boost && input.move.y > 0.3) this.game.cameraRig.fovKick = Math.max(this.game.cameraRig.fovKick, Math.min(this.velocity.length() / 8, 25));
      } else {
        const sp = (input.down('sprint') ? s.sprintSpeed : s.walkSpeed) * this.speedMultiplier;
        const control = this.grounded ? 1 : s.airControl;
        const tx = _wish.x * sp,
          tz = _wish.z * sp;
        const k = 1 - Math.exp(-dt * (this.grounded ? 12 : 3) * control);
        this.velocity.x += (tx - this.velocity.x) * k;
        this.velocity.z += (tz - this.velocity.z) * k;
        // buffered jump + coyote time
        if (this.canJump && input.buffered('jump')) {
          input.consume('jump');
          this.velocity.y = s.jumpSpeed;
          this.grounded = false;
          this._groundGrace = 0;
          this.game.events.emit('hero:jump', {});
        }
        this.velocity.y += GRAVITY * s.gravityScale * dt;
      }
    }

    // integrate via character controller
    const prevVy = this.velocity.y;
    _move.copy(this.velocity).multiplyScalar(dt);
    this.cc.computeColliderMovement(
      this.collider,
      _move,
      undefined,
      this.ghost ? groups(G.HERO, G.STATIC) : undefined,
    );
    const m = this.cc.computedMovement();
    const wasGrounded = this.grounded;
    this.grounded = this.cc.computedGrounded();
    const t = this.body.translation();
    const nx = t.x + m.x,
      ny = t.y + m.y,
      nz = t.z + m.z;
    this.body.setNextKinematicTranslation({ x: nx, y: ny, z: nz });
    this.position.set(nx, ny - this.halfHeight - this.radius, nz);

    // collisions killed velocity?
    if (dt > 0) {
      if (Math.abs(m.y) < Math.abs(_move.y) * 0.5 && !this.flying) this.velocity.y = Math.max(this.velocity.y, 0) * (this.grounded ? 0 : 1);
      if (this.grounded && this.velocity.y < 0) this.velocity.y = 0;
    }

    if (this.grounded && !wasGrounded) {
      const impact = -prevVy;
      if (this.flying) this.setFlying(false);
      this.game.events.emit('hero:land', { speed: impact });
      this.powerSet.onLand(impact);
      if (impact > s.landingImpactThreshold) {
        const power = (s.mass * impact * impact) / 2000; // kJ-ish
        this.game.damage(this.position, Math.min(2 + impact * 0.15, 14) * this.scale, power, { kind: 'impact', source: 'hero', fromHero: true });
        this.game.fx.shake(Math.min(impact / 40, 1.5), 0.4);
      }
    }
    this.airTime = this.grounded ? 0 : this.airTime + dt;
    this._groundGrace = this.grounded ? this.coyoteTime : Math.max(0, this._groundGrace - dt);
    if (this.flying) {
      this._groundGrace = 0;
      input.consume('jump'); // jump = ascend while flying; don't carry it into a hop on landing
    }
    if (this.position.y < -30) {
      this.position.copy(this.game.world.spawnPoint);
      this.body.setNextKinematicTranslation({ x: this.position.x, y: this.position.y + 2, z: this.position.z });
      this.velocity.set(0, 0, 0);
    }

    // facing & model
    const hv = Math.hypot(this.velocity.x, this.velocity.z);
    if (this.flying && this.velocity.lengthSq() > 4) this.facing = Math.atan2(this.velocity.x, this.velocity.z);
    else if (hv > 0.5) this.facing = Math.atan2(this.velocity.x, this.velocity.z);
    if (this.faceAim || input.down('a1') || input.down('a2') || this.abilityState.some((a) => a.active)) this.facing = this.game.cameraRig.yaw + Math.PI; // face aim while attacking
    const g = this.model.group;
    g.position.copy(this.position);
    let dy = this.facing - g.rotation.y;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    g.rotation.y += dy * (1 - Math.exp(-dt * 14));
    this.model.animate(dt, {
      speed: hv,
      grounded: this.grounded,
      flying: this.flying,
      flySpeed: this.velocity.length(),
      verticalSpeed: this.velocity.y,
    });
  }

  /** The GLB arrived after spawn: afterimage copies of the hero must be re-made from the new node tree. */
  _reskinClones() {
    const fx = this.powerSet.fx;
    const old = fx?.after;
    if (!old) return;
    const color = old.pool[0]?.mat.color.getHex();
    fx.after = new old.constructor(old.scene, this.model.group, color, old.pool.length);
    old.dispose();
  }

  dispose() {
    this.model.skinCancelled = true;
    this.model.skin?.dispose();
    this.powerSet.dispose();
    this.game.scene.remove(this.model.group);
    this.game.physics.world.removeCharacterController(this.cc);
    this.game.physics.removeBody(this.body);
  }
}

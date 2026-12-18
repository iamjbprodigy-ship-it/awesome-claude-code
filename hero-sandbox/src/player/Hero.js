import * as THREE from 'three';
import { G, GRAVITY, groups } from '../core/Physics.js';
import { HeroModel } from './HeroModel.js';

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
 *   moveOverride may return 'integrated' when it already moved the body itself (e.g. sub-stepped through
 *   hero.cc + body.setTranslation): Hero then skips its own integration but still updates grounded, position,
 *   landing events and the model.
 *
 * Game-feel (Game-Feel/Audio owner):
 *   hero.squash(amount, duration)   brief squash (+amount) / stretch (-amount) of the model, volume-preserving,
 *                                   damped-spring overshoot. Auto on landings (by impact) and big jumps.
 *   hero.surface                    'ground' | 'road' | 'grass' | 'roof' | 'debris' | 'metal' | 'water' — underfoot
 *   hero.walkPhase                  stride phase (radians); a `hero:footstep` event fires each foot plant
 *   Coyote time (0.12 s) + jump/ability input buffering (0.15 s) are built in.
 *   takeDamage while invulnerable still calls powerSet.onDamaged(amount, {...source, blocked: true}).
 *   hero.teleport(pos)              instant move (feet position); emits hero:teleported {hero, position}
 * Extra events: hero:footstep {position, surface, speed, weight, foot} · hero:ultimate {index} · hero:teleported
 */
const COYOTE = 0.12;
const BUFFER = 0.15;
const _move = new THREE.Vector3();
const _wish = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _o = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);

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
    // game feel
    this.surface = 'ground';
    this.walkPhase = 0;
    this._t = 0;
    this._lastGroundedT = -1;
    this._jumpedT = -1;
    this._surfaceT = -1;
    this._lastStepT = 0;
    this._sq = null; // { amt, dur, t }
    this._sqApplied = { x: 1, y: 1, z: 1 };
    this._offs = [game.events.on('hero:jump', (e) => this._onJumpEvent(e))];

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

  /**
   * Move the hero instantly (respawn, mission warps). Sets the body translation now and for the next step,
   * zeroes velocity and emits `hero:teleported {hero, position}` so powers can reset their own movement state.
   */
  teleport(pos) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;
    const c = { x: pos.x, y: pos.y + this.halfHeight + this.radius + 0.05, z: pos.z };
    this.body.setTranslation(c, true);
    this.body.setNextKinematicTranslation(c);
    this.game.physics.world.propagateModifiedBodyPositionsToColliders?.();
    this.position.set(pos.x, pos.y + 0.05, pos.z);
    this.velocity.set(0, 0, 0);
    this.grounded = false;
    this.airTime = 0;
    this._lastGroundedT = -1;
    this.model.group.position.copy(this.position);
    this.game.events.emit('hero:teleported', { hero: this, position: this.position.clone() });
  }

  setFlying(v) {
    if (v && !this.stats.canFly) return;
    if (this.flying === v) return;
    this.flying = v;
    if (v) this.velocity.y = Math.max(this.velocity.y, 4);
    this.game.events.emit('hero:fly', { flying: v });
  }

  /**
   * Squash (amount > 0) or stretch (amount < 0) the model briefly. Volume-preserving, with a springy overshoot.
   * Overlapping calls keep the stronger one.
   */
  squash(amount = 0.2, duration = 0.3) {
    if (!Number.isFinite(amount) || !(duration > 0)) return;
    amount = Math.max(-0.45, Math.min(0.45, amount));
    if (this._sq && Math.abs(this._sqValue()) > Math.abs(amount)) return;
    this._sq = { amt: amount, dur: duration, t: 0 };
  }

  _sqValue() {
    const q = this._sq;
    if (!q) return 0;
    const k = q.t / q.dur;
    if (k >= 1) return 0;
    // fast attack (first 12%), then a damped spring back with one overshoot
    const a = k < 0.12 ? Math.sin((k / 0.12) * Math.PI * 0.5) : Math.exp(-4.5 * (k - 0.12)) * Math.cos((k - 0.12) * 9);
    return q.amt * a * (1 - k * k);
  }

  _onJumpEvent(e = {}) {
    if (!this.alive) return;
    this._jumpedT = this._t;
    if (e.leap || this.velocity.y > 22) this.squash(-0.28, 0.45);
    else this.squash(-0.12, 0.28);
  }

  takeDamage(amount, source = {}) {
    if (!this.alive) return;
    if (this.invulnerable) {
      // still let the power set react (reflect shields, rage...) but no health is lost
      try {
        this.powerSet.onDamaged(amount, { ...source, blocked: true });
      } catch (e) {
        /* a power hook must never break damage */
      }
      return;
    }
    amount = this.powerSet.onDamaged(amount, source) * (1 - (this.stats.damageResist ?? 0));
    if (!(amount > 0)) return;
    this.health -= amount;
    this.lastHitTime = this.game.time;
    if (source.direction) this.velocity.addScaledVector(source.direction, Math.min(amount / 20, 15));
    const frac = amount / this.stats.maxHealth;
    if (frac > 0.06) {
      // big hit taken: camera punch + flash (the haptic is done by the HUD's hero:damaged handler)
      const k = Math.min(1, frac * 5);
      if (source.direction) this.game.cameraRig?.punch?.(source.direction, 0.25 + k * 0.6);
      this.game.cameraRig?.microShake?.(0.4 + k * 0.6, 0.18);
      this.game.renderPipeline?.hitFlash?.(0.25 + k * 0.5);
    }
    this.game.events.emit('hero:damaged', { amount, source });
    if (this.health <= 0) {
      this.health = 0;
      this.alive = false;
      this.game.events.emit('hero:died', {});
    }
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
      // input buffering: a press up to BUFFER s before the ability is ready still fires
      // (hold abilities additionally need the button still down)
      const want = input.pressed(btn) || (!st.active && input.pressedWithin?.(btn, BUFFER) && (!a.hold || input.down(btn)));
      if (want && st.cooldownLeft <= 0 && this.energy >= (a.energy ?? 0)) {
        input.consume?.(btn);
        this.energy -= a.energy ?? 0;
        st.active = true;
        if (i === 3) {
          this.game.ui?.haptic?.([20, 30, 60]);
          this.game.renderPipeline?.chromaticPulse?.(0.6);
          this.game.events.emit('hero:ultimate', { index: i });
        }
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
    this._t += dt;
    this._undoSquash();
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

    let integrated = false;
    if (this.moveOverride) {
      integrated = this.moveOverride(dt) === 'integrated';
    } else {
      this.forward(_fwd);
      _right.set(-_fwd.z, 0, _fwd.x);
      _wish.set(0, 0, 0).addScaledVector(_fwd, input.move.y).addScaledVector(_right, input.move.x);

      if (this.flying) {
        const boost = input.down('sprint');
        const sp = (boost ? s.flyBoostSpeed : s.flySpeed) * this.speedMultiplier;
        // fly toward camera aim when moving forward
        const aim = this.aimDir(_move);
        const wish3 = new THREE.Vector3()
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
        const hv0 = Math.hypot(this.velocity.x, this.velocity.z);
        const tl = Math.hypot(tx, tz);
        let rate;
        if (tl < 0.05) rate = this.grounded ? 10 : 1.5 * control; // deceleration: ease-out to a stop
        else {
          const dot = hv0 > 0.1 ? (this.velocity.x * tx + this.velocity.z * tz) / (hv0 * tl) : 1;
          if (this.grounded && hv0 < 2.5 * this.scale && dot < 0.7) {
            // turn-in-place snap: at low speed redirect the momentum instantly instead of skidding round
            this.velocity.x = (tx / tl) * hv0;
            this.velocity.z = (tz / tl) * hv0;
            rate = 14;
          } else if (dot < -0.2) rate = this.grounded ? 16 : 4 * control; // reversing: brake hard
          else rate = this.grounded ? (hv0 < tl * 0.5 ? 14 : 8) : 3 * control; // punchy launch, eased top end
        }
        const k = 1 - Math.exp(-dt * rate);
        this.velocity.x += (tx - this.velocity.x) * k;
        this.velocity.z += (tz - this.velocity.z) * k;
        // coyote time + jump buffering
        const coyote = this._t - this._lastGroundedT < COYOTE && this._jumpedT < this._lastGroundedT;
        if ((this.grounded || coyote) && (input.pressed('jump') || input.pressedWithin?.('jump', BUFFER))) {
          input.consume?.('jump');
          this.velocity.y = s.jumpSpeed;
          this.grounded = false;
          this._lastGroundedT = -1;
          this.game.events.emit('hero:jump', {});
        }
        this.velocity.y += GRAVITY * s.gravityScale * dt;
      }
    }

    // integrate via character controller
    const prevVy = this.velocity.y;
    const wasGrounded = this.grounded;
    _move.copy(this.velocity).multiplyScalar(dt);
    let m = _move;
    if (integrated) {
      // the power already moved the body (setTranslation); just adopt the result
      const t = this.body.translation();
      this.grounded = this.cc.computedGrounded();
      this.body.setNextKinematicTranslation({ x: t.x, y: t.y, z: t.z });
      this.position.set(t.x, t.y - this.halfHeight - this.radius, t.z);
    } else {
      this.cc.computeColliderMovement(
        this.collider,
        _move,
        undefined,
        this.ghost ? groups(G.HERO, G.STATIC) : undefined,
      );
      m = this.cc.computedMovement();
      this.grounded = this.cc.computedGrounded();
      const t = this.body.translation();
      const nx = t.x + m.x,
        ny = t.y + m.y,
        nz = t.z + m.z;
      this.body.setNextKinematicTranslation({ x: nx, y: ny, z: nz });
      this.position.set(nx, ny - this.halfHeight - this.radius, nz);
    }

    // collisions killed velocity?
    if (dt > 0 && !integrated) {
      if (Math.abs(m.y) < Math.abs(_move.y) * 0.5 && !this.flying) this.velocity.y = Math.max(this.velocity.y, 0) * (this.grounded ? 0 : 1);
      if (this.grounded && this.velocity.y < 0) this.velocity.y = 0;
    }

    if (this.grounded && !wasGrounded) {
      const impact = -prevVy;
      if (this.flying) this.setFlying(false);
      this._probeSurface(true);
      this.game.events.emit('hero:land', { speed: impact, surface: this.surface });
      this.powerSet.onLand(impact);
      if (impact > 3) this.squash(Math.min(0.06 + impact * 0.009, 0.38), Math.min(0.25 + impact * 0.006, 0.5));
      if (impact > 20) this.game.ui?.haptic?.(Math.round(Math.min(8 + impact * 0.8, 70)));
      if (impact > s.landingImpactThreshold) {
        const power = (s.mass * impact * impact) / 2000; // kJ-ish
        this.game.damage(this.position, Math.min(2 + impact * 0.15, 14) * this.scale, power, { kind: 'impact', source: 'hero', fromHero: true });
        this.game.fx.shake(Math.min(impact / 40, 1.5), 0.4);
      }
    }
    if (this.grounded) this._lastGroundedT = this._t;
    this.airTime = this.grounded ? 0 : this.airTime + dt;
    if (this.position.y < -30) this.teleport(_o.copy(this.game.world.spawnPoint).setY(this.game.world.spawnPoint.y + 1));

    // facing & model
    const hv = Math.hypot(this.velocity.x, this.velocity.z);
    if (this.flying && this.velocity.lengthSq() > 4) this.facing = Math.atan2(this.velocity.x, this.velocity.z);
    else if (hv > 0.5) this.facing = Math.atan2(this.velocity.x, this.velocity.z);
    const abl = this.powerSet.abilities;
    // face aim while attacking; hold abilities (e.g. slow-time focus) don't count unless the power sets faceAim
    const attacking =
      (input.down('a1') && !abl[0]?.hold) || (input.down('a2') && !abl[1]?.hold) || this.abilityState.some((a, i) => a.active && !abl[i]?.hold);
    if (this.faceAim || attacking) this.facing = this.game.cameraRig.yaw + Math.PI; // face aim while attacking
    const g = this.model.group;
    g.position.copy(this.position);
    let dy = this.facing - g.rotation.y;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    // snappy turn at low speed (turn-in-place), weightier arcs at speed
    const turnRate = this.flying ? 10 : hv < 3 * this.scale ? 26 : Math.max(10, 18 - hv * 0.3);
    g.rotation.y += dy * (1 - Math.exp(-dt * turnRate));
    this._footsteps(dt, hv);
    this.model.animate(dt, {
      speed: hv,
      grounded: this.grounded,
      flying: this.flying,
      flySpeed: this.velocity.length(),
      verticalSpeed: this.velocity.y,
    });
    this._applySquash(dt);
  }

  // ------------------------------------------------------------ game-feel helpers
  _undoSquash() {
    const a = this._sqApplied;
    if (a.x === 1 && a.y === 1) return;
    const sc = this.model.group.scale;
    sc.x /= a.x;
    sc.y /= a.y;
    sc.z /= a.z;
    a.x = a.y = a.z = 1;
  }

  _applySquash(dt) {
    if (!this._sq) return;
    this._sq.t += dt;
    const v = this._sqValue();
    if (this._sq.t >= this._sq.dur) this._sq = null;
    if (Math.abs(v) < 1e-4) return;
    const sy = 1 - v;
    const sxz = 1 / Math.sqrt(sy);
    const sc = this.model.group.scale;
    sc.x *= sxz;
    sc.y *= sy;
    sc.z *= sxz;
    this._sqApplied.x = sxz;
    this._sqApplied.y = sy;
    this._sqApplied.z = sxz;
  }

  /** Downward raycast -> this.surface. Throttled unless forced. */
  _probeSurface(force = false) {
    if (!force && this._t - this._surfaceT < 0.12) return;
    this._surfaceT = this._t;
    const p = this.position;
    const W = this.game.world;
    if (W?.isWater?.(p.x, p.z) && p.y < (W.waterLevel ?? -1.2) + 0.8) {
      this.surface = 'water';
      return;
    }
    _o.set(p.x, p.y + 0.5, p.z);
    const hit = this.game.physics.raycast(_o, _down, 1.6 + 0.3 * this.scale, G.STATIC | G.DEBRIS | G.PROP, this.body);
    const ud = hit?.userData;
    let s = 'ground';
    if (ud) {
      if (ud.type === 'building') s = p.y > 3 ? 'roof' : 'ground';
      else if (ud.type === 'debris') s = 'debris';
      else if (ud.type === 'prop') s = 'metal';
      else if (ud.type === 'ground') {
        const k = String(ud.kind ?? '');
        s = /park|grass|lawn|tree/.test(k) ? 'grass' : /road|street|asphalt|bridge|avenue/.test(k) ? 'road' : 'ground';
      }
    }
    this.surface = s;
  }

  /** Foot plants synced to a walk phase (same cadence formula as HeroModel). */
  _footsteps(dt, hv) {
    if (!this.grounded || this.flying || hv < 0.6) {
      this.walkPhase = 0;
      return;
    }
    this._probeSurface();
    const prev = Math.floor(this.walkPhase / Math.PI);
    this.walkPhase += dt * (2 + (hv / this.scale) * 1.4);
    const now = Math.floor(this.walkPhase / Math.PI);
    if (now !== prev && this._t - this._lastStepT > 0.07) {
      this._lastStepT = this._t;
      this.game.events.emit('hero:footstep', {
        position: this.position,
        surface: this.surface,
        speed: hv,
        weight: ((this.stats.mass ?? 90) / 90) * this.scale,
        foot: now & 1,
        hero: this,
      });
    }
  }

  dispose() {
    for (const off of this._offs) off?.();
    this.powerSet.dispose();
    this.game.scene.remove(this.model.group);
    this.game.physics.world.removeCharacterController(this.cc);
    this.game.physics.removeBody(this.body);
  }
}

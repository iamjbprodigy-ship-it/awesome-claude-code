import * as THREE from 'three';
import { PowerSet } from './PowerSet.js';
import { G, GRAVITY, groups } from '../core/Physics.js';
import { VoltModel, VOLT_ENERGY } from './volt/VoltModel.js';
import { SpeedTrail, Afterimages, Bolts, VortexFX, FocusOverlay } from './volt/VoltFX.js';

/**
 * VOLT — original speedster. Charcoal suit, electric-cyan energy seams and visor.
 *
 * Movement (Volt owns locomotion through hero.moveOverride):
 *   walk 9 m/s · Sprint ramps to 120 m/s in ~1 s · turn rate = 300 m/s² lateral grip / speed (≥2.4 rad/s)
 *   opposite stick at speed = hard brake (220 m/s²) · release = skid stop (160 m/s²)
 *   anti-tunnelling: displacement split into ≤1.4 m sub-steps through the character controller
 *   above 20 m/s the runner only collides with STATIC geometry; dynamic props/debris/NPCs are ploughed
 *   (mass × velocity impulse + kinetic-energy damage) instead of stopping him dead.
 *   wall-run: ≥22 m/s with stick into a wall → run up it, vault over the top; jump/let go = kick off.
 *   water: ≥25 m/s skims the surface (splash spray), slower = sink to swimming depth.
 *   slipstream: debris/props near the path are blown aside, NPCs knocked down, sonic boom at 60 m/s.
 *
 * Abilities:
 *   A1 Blitz Strikes  (tap)  auto-lunge ≤8 m, 12 hits in 0.3 s + finisher; power scales with run speed
 *   A2 Lightning Throw(tap)  250 m electric bolt (900 power, r3) chaining to 3 nearby NPCs
 *   A3 Speed Focus    (hold) world timeScale → 0.08 while Volt runs in real time; drains 35 energy/s
 *   A4 Vortex         (ult)  3 s of 108 m/s laps that spin up a debris tornado, then hurls it outward
 */
const WALK = 9;
const SPRINT = 120;
const ACCEL = 118; // m/s² while sprinting
const LAT_GRIP = 300; // m/s² lateral grip -> turning radius grows with speed
const BRAKE = 220;
const SKID = 160;
const MAX_STEP = 1.4; // m per controller sub-step
const GHOST_SPEED = 20;
const WALL_MIN = 22;
const WATER_MIN = 25;
const BOOM_SPEED = 60;
const FOCUS_SCALE = 0.08;
const FOCUS_DRAIN = 35;
const VORTEX_TIME = 3;
const VORTEX_R = 6;
const VORTEX_W = 18; // rad/s -> 108 m/s at 6 m

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _wish = new THREE.Vector3();
const _chunk = new THREE.Vector3();

const clamp = THREE.MathUtils.clamp;

export class Volt extends PowerSet {
  static id = 'volt';
  static displayName = 'Volt';
  static tagline = 'Outrun the lightning';
  static description =
    'A courier caught in a particle-storm now lives a hundred times faster than the world. Sprint to 120 m/s, run up skyscrapers and across rivers, slow time to a crawl and spin up tornadoes.';
  static color = '#33e6ff';
  static ratings = { strength: 2, speed: 5, durability: 2, range: 3 };

  constructor(game, hero) {
    super(game, hero);
    this.vel = new THREE.Vector3(); // true velocity (hero.velocity only carries the last sub-step)
    this._set = new THREE.Vector3();
    this.mode = 'run'; // run | wall | lunge | vortex
    this.time = 0;
    this.wall = { n: new THREE.Vector3(), speed: 0 };
    this.lunge = null;
    this.flurry = null;
    this.vortex = null;
    this.vortexFade = 0;
    this.focusing = false;
    this.focusLevel = 0;
    this.boomArmed = true;
    this.windT = 0;
    this.knockT = 0;
    this.afterT = 0;
    this.sparkT = 0;
    this.splashT = 0;
    this.throwT = 0;
    this.bank = 0;
    this.prevFacing = 0;
    this.phase = 0;
    this.plowed = new WeakMap();
    this.fx = null;
    this.baseDistance = game.cameraRig?.distance ?? 7;
    this._moveFn = (dt) => this._move(dt);
    this._offDied = game.events?.on?.('hero:died', () => {
      this._endFocus(true);
      this._endVortex(false);
    });

    this.abilities = [
      { id: 'blitz', label: 'Blitz', icon: '👊', cooldown: 0.8, energy: 8, onPress: () => this._blitz() },
      { id: 'bolt', label: 'Bolt', icon: '⚡', cooldown: 1.1, energy: 14, onPress: () => this._throw() },
      {
        id: 'focus',
        label: 'Focus',
        icon: '⏳',
        cooldown: 0.6,
        energy: 8,
        hold: true,
        onPress: () => this._startFocus(),
        onHold: (dt) => this._holdFocus(dt),
        onRelease: () => this._endFocus(false),
      },
      { id: 'vortex', label: 'Vortex', icon: '🌀', cooldown: 12, energy: 60, onPress: () => this._startVortex() },
    ];
  }

  get stats() {
    return {
      ...super.stats,
      maxHealth: 900,
      maxEnergy: 100,
      energyRegen: 18,
      walkSpeed: WALK,
      sprintSpeed: SPRINT,
      jumpSpeed: 11,
      gravityScale: 2.2,
      airControl: 0.35,
      mass: 80,
      damageResist: 0.1,
      landingImpactThreshold: 1e9, // Volt computes landing impacts from his true (un-sub-stepped) velocity
    };
  }

  buildModel() {
    this.model = new VoltModel();
    this.model.volt = this;
    return this.model;
  }

  // ---------------------------------------------------------------------------
  // helpers

  get speed() {
    return Math.hypot(this.vel.x, this.vel.z);
  }

  _ensureFx() {
    if (this.fx || !this.game.scene) return;
    const scene = this.game.scene;
    const q = this.game.quality;
    this.fx = {
      trail: new SpeedTrail(scene, VOLT_ENERGY, { max: q === 'low' ? 48 : 72 }),
      after: this.model ? new Afterimages(scene, this.model.group, VOLT_ENERGY, q === 'low' ? 4 : 6) : null,
      bolts: new Bolts(scene, VOLT_ENERGY),
      vortex: new VortexFX(scene, VOLT_ENERGY, q === 'low' ? 220 : 380),
      overlay: null,
    };
  }

  _sound(name, opts) {
    try {
      this.game.audio?.play?.(name, opts);
    } catch {
      /* audio is optional */
    }
  }

  _targets(pos, r) {
    try {
      return (this.game.npcs?.findTargets?.(pos, r) ?? []).filter((t) => t && t.alive !== false && t.position);
    } catch {
      return [];
    }
  }

  _isWater(x, z) {
    try {
      return !!this.game.world?.isWater?.(x, z);
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // frame

  update(dt) {
    this._ensureFx();
    this.time += dt;
    const hero = this.hero;
    if (hero.moveOverride !== this._moveFn) hero.moveOverride = this._moveFn;

    // slow-time ramp (real time)
    const want = this.focusing ? 1 : 0;
    this.focusLevel += (want - this.focusLevel) * (1 - Math.exp(-dt * 16));
    if (Math.abs(want - this.focusLevel) < 0.01) this.focusLevel = want;
    if (this.focusing || this.focusLevel > 0) {
      this.game.timeScale = 1 + (FOCUS_SCALE - 1) * this.focusLevel;
      this._tsOwned = true;
    } else if (this._tsOwned) {
      this._restoreTime();
    }
    this.fx?.overlay?.set(this.focusLevel);

    if (this.flurry) this._updateFlurry(dt);
    if (this.vortex) this._updateVortex(dt);
    this.throwT = Math.max(0, this.throwT - dt);
  }

  // ---------------------------------------------------------------------------
  // locomotion

  _move(dt) {
    if (dt <= 0) return;
    const hero = this.hero;
    const game = this.game;
    const input = game.input;

    // absorb external velocity changes (knockback, respawn)
    if (hero.velocity.lengthSq() === 0 && this._set.lengthSq() > 0) this.vel.set(0, 0, 0);
    else {
      _d.subVectors(hero.velocity, this._set);
      this.vel.x += _d.x;
      this.vel.z += _d.z;
      if (_d.y > 2) this.vel.y += _d.y;
    }
    if (hero.grounded && this.vel.y < 0) this.vel.y = 0;

    hero.forward(_fwd);
    _right.set(-_fwd.z, 0, _fwd.x);
    _wish.set(0, 0, 0).addScaledVector(_fwd, input.move.y).addScaledVector(_right, input.move.x);
    const mag = Math.min(_wish.length(), 1);
    if (mag > 1e-3) _wish.divideScalar(_wish.length());

    if (this.mode === 'vortex') this._moveVortex(dt);
    else if (this.mode === 'lunge') this._moveLunge(dt);
    else if (this.mode === 'wall') this._moveWall(dt, mag);
    else this._moveRun(dt, mag, input);

    const filter = this.speed > GHOST_SPEED || this.mode !== 'run' ? groups(G.HERO, G.STATIC) : undefined;
    hero.ghost = filter !== undefined;
    this._integrate(dt, filter);
  }

  _moveRun(dt, mag, input) {
    const hero = this.hero;
    const game = this.game;
    const pos = hero.position;
    let speed = this.speed;
    const sprint = input.down('sprint');

    // water
    const waterY = game.world?.waterLevel ?? 0;
    const inWater = this._isWater(pos.x, pos.z) && pos.y < waterY + 0.6;
    const skimming = inWater && speed > WATER_MIN && this.vel.y <= 1;
    const submerged = inWater && !skimming;
    const traction = hero.grounded || inWater;

    if (traction) {
      const target = mag * (sprint ? SPRINT : submerged ? 4 : WALK);
      const curDir = speed > 0.01 ? _v.set(this.vel.x / speed, 0, this.vel.z / speed) : _v.copy(_wish);
      if (mag > 0.1) {
        if (speed < 3) curDir.copy(_wish);
        else {
          const dot = curDir.dot(_wish);
          if (dot < -0.5 && speed > 25) {
            speed = Math.max(0, speed - BRAKE * dt);
            this._skidFx(speed);
          } else {
            const cross = curDir.x * _wish.z - curDir.z * _wish.x;
            const ang = Math.atan2(cross, dot);
            const rate = clamp(LAT_GRIP / speed, 2.4, 14) * (submerged ? 0.5 : 1);
            const turn = clamp(ang, -rate * dt, rate * dt);
            const c = Math.cos(turn), s = Math.sin(turn);
            const x = curDir.x * c - curDir.z * s;
            const z = curDir.x * s + curDir.z * c;
            curDir.set(x, 0, z);
          }
        }
        if (speed < target) speed = Math.min(target, speed + (speed < WALK ? 70 : ACCEL) * (submerged ? 0.5 : 1) * dt);
        else speed = Math.max(target, speed - (sprint ? 50 : 140) * dt);
      } else {
        if (speed > 30) this._skidFx(speed);
        speed = Math.max(0, speed - SKID * dt);
      }
      this.vel.x = curDir.x * speed;
      this.vel.z = curDir.z * speed;

      if (input.pressed('jump')) {
        this.vel.y = (this.stats.jumpSpeed ?? 11) + Math.min(speed * 0.06, 7);
        game.events.emit('hero:jump', {});
      }
    } else if (mag > 0.1) {
      // air control: steer a bit, can't accelerate past current speed
      const before = speed;
      this.vel.x += _wish.x * mag * 14 * dt;
      this.vel.z += _wish.z * mag * 14 * dt;
      const after = this.speed;
      if (after > Math.max(before, WALK)) {
        const k = Math.max(before, WALK) / after;
        this.vel.x *= k;
        this.vel.z *= k;
      }
    }

    if (skimming) {
      // dynamic-pressure lift keeps the runner on the surface
      this.vel.y = Math.max(this.vel.y, (waterY - pos.y) * 12);
      this.splashT -= dt;
      if (this.splashT <= 0) {
        this.splashT = 0.04;
        const s = this.speed;
        game.fx?.burst(_p.set(pos.x, waterY + 0.1, pos.z), {
          count: game.quality === 'low' ? 4 : 8,
          color: 0xd8f4ff,
          speed: 4 + s * 0.06,
          dir: _q.set(-this.vel.x / s, 0.9, -this.vel.z / s).normalize(),
          spread: 0.7,
          life: 0.6,
          size: 0.45,
        });
      }
    } else if (submerged) {
      const targetY = waterY - 1.1;
      this.vel.y += ((targetY - pos.y) * 3 - this.vel.y) * (1 - Math.exp(-dt * 4));
    } else {
      this.vel.y += GRAVITY * (this.stats.gravityScale ?? 2.2) * dt;
    }

    // wall-run detection (predictive ray along travel)
    speed = this.speed;
    if (speed > WALL_MIN && mag > 0.3) {
      const dir = _v.set(this.vel.x / speed, 0, this.vel.z / speed);
      const into = dir.dot(_wish);
      if (into > 0.5) {
        const o = _p.copy(pos).setY(pos.y + 1.0);
        const reach = speed * dt + hero.radius + 0.8;
        const hit = game.physics.raycast(o, dir, reach, G.STATIC, hero.body);
        const type = hit?.userData?.type;
        if (hit && Math.abs(hit.normal.y) < 0.35 && type !== 'ground' && _wish.dot(hit.normal) < -0.5) {
          this.mode = 'wall';
          this.wall.n.copy(hit.normal).setY(0).normalize();
          this.wall.speed = clamp(speed * 0.8, 20, 75);
          // close the gap to the wall this frame, rest goes upward
          const gap = Math.max(0, hit.distance - hero.radius - 0.05);
          this.vel.set(dir.x * gap / dt, this.wall.speed, dir.z * gap / dt);
          this._sound('whoosh', { position: pos, volume: 0.6 });
        }
      }
    }
  }

  _moveWall(dt, mag) {
    const hero = this.hero;
    const game = this.game;
    const n = this.wall.n;
    const pos = hero.position;
    const into = mag > 0.1 ? -_wish.dot(n) * mag : 0;
    const o = _p.copy(pos).setY(pos.y + 0.9);
    const hit = game.physics.raycast(o, _q.copy(n).negate(), hero.radius + 1.4, G.STATIC, hero.body);
    hero.facing = Math.atan2(-n.x, -n.z);
    this.wall.speed -= 5 * dt;

    if (!hit) {
      // over the top: vault onto the roof
      this.mode = 'run';
      this.vel.set(-n.x * 12, clamp(this.wall.speed * 0.35, 9, 22), -n.z * 12);
      this._sound('whoosh', { position: pos, volume: 0.5, pitch: 1.3 });
      return;
    }
    if (game.input.pressed('jump') || into < 0.2 || this.wall.speed < 9) {
      // kick off the wall
      const jump = game.input.pressed('jump');
      this.mode = 'run';
      this.vel.set(n.x * (jump ? 16 : 5), jump ? 9 : 0, n.z * (jump ? 16 : 5));
      return;
    }
    const tangent = _v.crossVectors(UP, n); // along the wall
    const lateral = mag > 0.1 ? _wish.dot(tangent) * 14 : 0;
    this.vel.set(-n.x * 3 + tangent.x * lateral, this.wall.speed, -n.z * 3 + tangent.z * lateral);
    this.sparkT -= dt;
    if (this.sparkT <= 0) {
      this.sparkT = 0.05;
      game.fx?.burst(_p.copy(pos).addScaledVector(n, -0.35), { count: 4, color: VOLT_ENERGY, speed: 6, life: 0.3, size: 0.25, gravity: 4 });
    }
  }

  _moveLunge(dt) {
    const L = this.lunge;
    L.t += dt;
    const tp = this._targetPos(L.target, _p);
    const pos = this.hero.position;
    _d.set(tp.x - pos.x, 0, tp.z - pos.z);
    const dist = _d.length();
    const stop = 1.1;
    if (dist <= stop + 0.05 || L.t > 0.25) {
      this.mode = 'run';
      this.vel.set(0, Math.min(this.vel.y, 0), 0);
      this.lunge = null;
      this._beginFlurry(L.target, L.speedAtPress);
      return;
    }
    const step = Math.min(dist - stop, 110 * dt);
    _d.multiplyScalar(step / dist / dt);
    this.vel.set(_d.x, this.vel.y + GRAVITY * 2.2 * dt, _d.z);
    if (this.hero.grounded && this.vel.y < 0) this.vel.y = 0;
  }

  _moveVortex(dt) {
    const V = this.vortex;
    const pos = this.hero.position;
    const r = 1.5 + (VORTEX_R - 1.5) * Math.min(V.t / 0.4, 1);
    V.phi += VORTEX_W * dt * Math.min(0.3 + V.t * 2, 1);
    const tx = V.center.x + Math.cos(V.phi) * r;
    const tz = V.center.z + Math.sin(V.phi) * r;
    this.vel.x = (tx - pos.x) / dt;
    this.vel.z = (tz - pos.z) / dt;
    const hs = Math.hypot(this.vel.x, this.vel.z);
    if (hs > 150) {
      this.vel.x *= 150 / hs;
      this.vel.z *= 150 / hs;
    }
    this.vel.y += GRAVITY * 2.2 * dt;
    if (this.hero.grounded && this.vel.y < 0) this.vel.y = 0;
  }

  /** Sub-stepped movement through the character controller; the last step is left to Hero.update. */
  _integrate(dt, filter) {
    const hero = this.hero;
    const game = this.game;
    const bounds = game.world?.bounds;
    if (bounds) {
      const p = hero.position;
      const nx = p.x + this.vel.x * dt,
        nz = p.z + this.vel.z * dt;
      if ((nx < bounds.min.x && this.vel.x < 0) || (nx > bounds.max.x && this.vel.x > 0)) this.vel.x = 0;
      if ((nz < bounds.min.z && this.vel.z < 0) || (nz > bounds.max.z && this.vel.z > 0)) this.vel.z = 0;
    }
    this._fallVy = this.vel.y;
    _w.copy(this.vel).multiplyScalar(dt);
    const len = _w.length();
    const steps = Math.min(Math.ceil(len / MAX_STEP), 24);
    const speed = this.speed;
    let blocked = false;
    if (steps > 1) {
      _chunk.copy(_w).divideScalar(steps);
      const hLen = Math.hypot(_chunk.x, _chunk.z);
      for (let i = 0; i < steps - 1; i++) {
        const t = hero.body.translation();
        _p.set(t.x, t.y, t.z);
        const moved = this._ccStep(_chunk, filter, hLen, _q);
        if (speed > GHOST_SPEED) this._plough(_p, _q, speed);
        if (hLen > 0.05 && moved < hLen * 0.5) {
          blocked = true;
          break;
        }
        if (_chunk.y < -0.01 && _q.y - _p.y > _chunk.y * 0.5 && hero.cc.computedGrounded()) {
          // landed mid-frame: stop falling for the remaining sub-steps
          _chunk.y = 0;
          if (this.vel.y < 0) this.vel.y = 0;
        }
      }
    } else {
      _chunk.copy(_w);
      const t = hero.body.translation();
      if (speed > GHOST_SPEED) this._plough(_p.set(t.x, t.y, t.z), _q.set(t.x + _w.x, t.y + _w.y, t.z + _w.z), speed);
    }

    if (blocked) {
      this.blockCount = (this.blockCount ?? 0) + 1;
      // slammed into a static obstacle we couldn't wall-run: lose the momentum
      if (speed > 40 && this.mode !== 'vortex') {
        game.fx?.shake(Math.min(speed / 150, 0.8), 0.25);
        game.fx?.burst(_p.copy(hero.position).setY(hero.position.y + 1), { count: 20, color: VOLT_ENERGY, speed: 10, life: 0.4, size: 0.35 });
        game.damage(_p.clone(), 3, (80 * speed * speed) / 4000, { kind: 'impact', fromHero: true, impulse: 0 });
        this._sound('smash', { position: hero.position, volume: 0.7 });
      }
      this.vel.x *= 0.1;
      this.vel.z *= 0.1;
      _chunk.set(0, Math.min(_chunk.y, 0), 0);
    }
    // Hero.update integrates this last sub-step; postAnimate restores the true velocity afterwards
    hero.velocity.copy(_chunk).divideScalar(dt);
    this._chunkNonZero = Math.abs(_chunk.x) + Math.abs(_chunk.z) > 1e-6;
  }

  /**
   * One controller sub-step. If a low obstacle (curb, planter, step < 0.8 m) stops us horizontally,
   * hop it: retry the step from 0.8 m higher (snap-to-ground/gravity bring us back down).
   * Writes the new body centre to `out`, returns horizontal distance moved.
   */
  _ccStep(chunk, filter, hLen, out) {
    const hero = this.hero;
    const world = this.game.physics.world;
    const t = hero.body.translation();
    hero.cc.computeColliderMovement(hero.collider, chunk, undefined, filter);
    let m = hero.cc.computedMovement();
    let mx = m.x, my = m.y, mz = m.z;
    let moved = Math.hypot(mx, mz);
    if (hLen > 0.05 && moved < hLen * 0.5) {
      hero.cc.computeColliderMovement(hero.collider, { x: 0, y: 0.8, z: 0 }, undefined, filter);
      const up = hero.cc.computedMovement().y;
      if (up > 0.3) {
        hero.body.setTranslation({ x: t.x, y: t.y + up, z: t.z }, false);
        world.propagateModifiedBodyPositionsToColliders?.();
        hero.cc.computeColliderMovement(hero.collider, { x: chunk.x, y: 0, z: chunk.z }, undefined, filter);
        m = hero.cc.computedMovement();
        const moved2 = Math.hypot(m.x, m.z);
        if (moved2 > moved + 0.05) {
          mx = m.x;
          my = up + m.y;
          mz = m.z;
          moved = moved2;
        }
      }
    }
    out.set(t.x + mx, t.y + my, t.z + mz);
    hero.body.setTranslation(out, false);
    world.propagateModifiedBodyPositionsToColliders?.();
    return moved;
  }

  _skidFx(speed) {
    this.sparkT -= 1 / 60;
    if (this.sparkT > 0 || !this.hero.grounded) return;
    this.sparkT = 0.03;
    const p = this.hero.position;
    this.game.fx?.burst(_p.set(p.x, p.y + 0.1, p.z), {
      count: 5,
      color: 0xfff0b0,
      speed: 3 + speed * 0.05,
      dir: _q.set(this.vel.x, 1.5, this.vel.z).normalize(),
      spread: 0.8,
      life: 0.35,
      size: 0.2,
    });
  }

  /** Dynamic bodies in the path get hit with the runner's momentum. */
  _plough(a, b, speed) {
    const game = this.game;
    const mid = _v.addVectors(a, b).multiplyScalar(0.5);
    const segLen = a.distanceTo(b);
    let list;
    try {
      list = game.physics.dynamicsInRadius(mid, segLen / 2 + 1.6);
    } catch {
      return;
    }
    if (!list.length) return;
    const dir = _d.set(this.vel.x / speed, 0, this.vel.z / speed);
    const now = this.time;
    for (const e of list) {
      const ud = e.userData;
      if (ud?.type === 'hero') continue;
      if ((this.plowed.get(e) ?? -1) > now - 0.3) continue;
      const t = e.body.translation();
      // distance from segment
      const ab = _w.subVectors(b, a);
      const l2 = ab.lengthSq() || 1;
      const k = clamp(((t.x - a.x) * ab.x + (t.y - a.y) * ab.y + (t.z - a.z) * ab.z) / l2, 0, 1);
      const cx = a.x + ab.x * k,
        cy = a.y + ab.y * k + 0.9,
        cz = a.z + ab.z * k;
      const dd = Math.hypot(t.x - cx, (t.y - cy) * 0.7, t.z - cz);
      if (dd > 1.5) continue;
      this.plowed.set(e, now);
      const mass = e.body.mass?.() ?? 100;
      const dv = Math.min(speed * 0.7, 60) * Math.min(1, 2500 / Math.max(mass, 1));
      e.body.wakeUp();
      e.body.applyImpulse({ x: dir.x * dv * mass, y: dv * mass * 0.25, z: dir.z * dv * mass }, true);
      e.body.applyTorqueImpulse({ x: (Math.random() - 0.5) * mass * 2, y: (Math.random() - 0.5) * mass * 2, z: (Math.random() - 0.5) * mass * 2 }, true);
      const pt = new THREE.Vector3(t.x, t.y, t.z);
      game.damage(pt, 1.5, Math.min((80 * speed * speed) / 2000, 1500), { kind: 'impact', fromHero: true, impulse: 0, direction: dir.clone() });
      game.fx?.burst(pt, { count: 10, color: VOLT_ENERGY, speed: 8, life: 0.3, size: 0.3 });
      if (mass > 500) {
        game.fx?.shake(0.25, 0.15);
        this._sound('smash', { position: pt, volume: 0.6 });
        // heavy things slow you down a little
        const keep = Math.max(0.7, 1 - mass / 15000);
        this.vel.x *= keep;
        this.vel.z *= keep;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // slipstream, sonic boom, NPC knockdown (called from postAnimate, after the move)

  _wake(dt) {
    const game = this.game;
    const hero = this.hero;
    const speed = this.mode === 'vortex' ? 0 : this.speed;
    const pos = hero.position;

    if (speed > BOOM_SPEED && this.boomArmed) {
      this.boomArmed = false;
      const c = _p.copy(pos).setY(pos.y + 1);
      game.fx?.shockwave(pos, 14, 0xcff8ff, 0.5);
      game.fx?.burst(c, { count: 24, color: 0xffffff, speed: 18, life: 0.35, size: 0.35, gravity: 0 });
      game.fx?.shake(0.35, 0.25);
      game.damage(c.clone(), 10, 60, { kind: 'impact', fromHero: true, impulse: 0, sonic: true });
      this._sound('sonic_boom', { position: pos, volume: 0.9 });
    } else if (speed < BOOM_SPEED * 0.7) this.boomArmed = true;

    if (speed > GHOST_SPEED) {
      this.windT -= dt;
      if (this.windT <= 0) {
        this.windT = 0.06;
        const dir = _d.set(this.vel.x / speed, 0, this.vel.z / speed);
        const c = _p.copy(pos).setY(pos.y + 1);
        const r = 4 + speed * 0.03;
        let list = [];
        try {
          list = game.physics.dynamicsInRadius(c, r);
        } catch {
          /* ignore */
        }
        for (const e of list) {
          if (e.userData?.type === 'hero') continue;
          const t = e.body.translation();
          _v.set(t.x - c.x, t.y - c.y, t.z - c.z);
          const d = _v.length();
          const along = _v.dot(dir);
          _v.addScaledVector(dir, -along).setY(0);
          if (_v.lengthSq() < 1e-4) _v.set(-dir.z, 0, dir.x);
          _v.normalize();
          const fall = 1 - d / r;
          const dv = speed * 0.06 * fall;
          const m = Math.min(e.body.mass?.() ?? 50, 250);
          e.body.wakeUp();
          // pushed aside, dragged along the slipstream, lifted
          e.body.applyImpulse({ x: (_v.x * 0.8 + dir.x * 0.6) * dv * m, y: dv * m * 0.35, z: (_v.z * 0.8 + dir.z * 0.6) * dv * m }, true);
        }
      }
    }
    if (speed > 30) {
      this.knockT -= dt;
      if (this.knockT <= 0) {
        this.knockT = 0.12;
        if (this._targets(pos, 3.5).length) {
          const dir = new THREE.Vector3(this.vel.x / speed, 0.4, this.vel.z / speed).normalize();
          game.damage(_p.copy(pos).setY(pos.y + 1).clone(), 3.5, 12 + speed * 0.1, { kind: 'impact', fromHero: true, impulse: 0, direction: dir });
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // A1 Blitz Strikes

  _targetPos(target, out) {
    if (!target) return out.copy(this.hero.position);
    if (target.kind === 'npc') return out.copy(target.ref.position);
    if (target.kind === 'body') {
      const t = target.ref.body.translation();
      return out.set(t.x, t.y, t.z);
    }
    return out.copy(target.point);
  }

  _blitz() {
    const hero = this.hero;
    const game = this.game;
    if (this.mode === 'vortex') return;
    const chest = hero.chest(new THREE.Vector3());
    const aim = hero.aimDir(new THREE.Vector3());
    const flat = new THREE.Vector3(aim.x, 0, aim.z).normalize();
    let best = null;
    let bestScore = Infinity;
    const consider = (kind, ref, p) => {
      _v.set(p.x - chest.x, 0, p.z - chest.z);
      const d = _v.length();
      if (d > 8) return;
      const facing = d > 0.01 ? _v.divideScalar(d).dot(flat) : 1;
      if (facing < -0.2) return;
      const score = d - facing * 3;
      if (score < bestScore) {
        bestScore = score;
        best = { kind, ref, point: null };
      }
    };
    for (const t of this._targets(chest, 8)) consider('npc', t, t.position);
    let dyn = [];
    try {
      dyn = game.physics.dynamicsInRadius(chest, 8);
    } catch {
      /* ignore */
    }
    for (const e of dyn) {
      const type = e.userData?.type;
      if (type === 'hero') continue;
      if ((e.body.mass?.() ?? 0) < 15 && type !== 'npc') continue;
      const t = e.body.translation();
      consider('body', e, t);
    }
    if (!best) {
      const hit = game.physics.raycast(chest, aim, 8, ~(G.HERO | G.SENSOR) & 0xffff, hero.body);
      if (hit) best = { kind: 'point', point: hit.point.clone() };
    }
    const speedAtPress = this.speed;
    if (!best) {
      // swing at the air in front
      this._beginFlurry({ kind: 'point', point: chest.clone().addScaledVector(aim, 1.5) }, speedAtPress);
      return;
    }
    const tp = this._targetPos(best, new THREE.Vector3());
    const dist = Math.hypot(tp.x - hero.position.x, tp.z - hero.position.z);
    if (dist > 1.6 && this.mode === 'run') {
      this.mode = 'lunge';
      this.lunge = { target: best, t: 0, speedAtPress };
      this.fx?.after?.spawn(0.5, 0.3);
      this._sound('whoosh', { position: hero.position, volume: 0.6, pitch: 1.4 });
    } else this._beginFlurry(best, speedAtPress);
  }

  _beginFlurry(target, speedAtPress) {
    this.flurry = { target, t: 0, hits: 0, next: 0, total: 12, momentum: speedAtPress };
  }

  _updateFlurry(dt) {
    const F = this.flurry;
    const hero = this.hero;
    const game = this.game;
    F.t += dt;
    while (F.t >= F.next && F.hits < F.total) {
      F.hits++;
      F.next += 0.3 / F.total;
      const last = F.hits === F.total;
      const chest = hero.chest(new THREE.Vector3());
      const tp = this._targetPos(F.target, new THREE.Vector3());
      if (F.target.kind !== 'point') tp.y = Math.max(tp.y, hero.position.y + 0.5);
      const dir = tp.clone().sub(chest);
      const dist = dir.length();
      if (dist < 0.01) hero.forward(dir);
      dir.normalize();
      hero.facing = Math.atan2(dir.x, dir.z);
      // fist ~ 4 kg at 150 m/s + carried body momentum
      const power = (last ? 3 : 1) * (140 + F.momentum * 4);
      const impulse = (last ? 4 : 1) * 80 * (12 + F.momentum * 0.5);
      const spread = new THREE.Vector3((Math.random() - 0.5) * 0.15, (Math.random() - 0.5) * 0.15, (Math.random() - 0.5) * 0.15);
      const d2 = dir.clone().add(spread).normalize();
      const hit = game.damageRay(chest, d2, dist + 1.5, power, { kind: 'blunt', fromHero: true, impulse, radius: last ? 2.5 : 1.2 });
      const at = hit ? hit.point : tp;
      if (!hit && F.target.kind !== 'point') {
        if (F.target.kind === 'body') {
          const b = F.target.ref.body;
          b.wakeUp();
          b.applyImpulse({ x: d2.x * impulse, y: d2.y * impulse + impulse * 0.2, z: d2.z * impulse }, true);
        }
        game.damage(at.clone(), last ? 2.5 : 1.2, power, { kind: 'blunt', fromHero: true, impulse: 0, direction: d2 });
      }
      game.fx?.burst(at, { count: last ? 30 : 6, color: last ? 0xffffff : VOLT_ENERGY, speed: last ? 16 : 9, life: 0.3, size: last ? 0.45 : 0.28 });
      if (F.hits % 3 === 0 || last) game.fx?.flash(at, VOLT_ENERGY, last ? 40 : 12, 12, 0.12);
      if (last) {
        if (!this.focusing) game.hitStop?.(0.06, 0.05);
        game.fx?.shockwave(at, 5, VOLT_ENERGY, 0.35);
        game.fx?.shake(0.35, 0.2);
      }
      this._sound('punch', { position: at, volume: last ? 1 : 0.45, pitch: 0.9 + Math.random() * 0.5 });
      this.fx?.after?.spawn(0.3, 0.18);
    }
    if (F.hits >= F.total) this.flurry = null;
  }

  // ---------------------------------------------------------------------------
  // A2 Lightning Throw

  _throw() {
    const hero = this.hero;
    const game = this.game;
    const chest = hero.chest(new THREE.Vector3());
    const aimDir = hero.aimDir(new THREE.Vector3());
    const right = new THREE.Vector3(-aimDir.z, 0, aimDir.x).normalize();
    const hand = chest.clone().addScaledVector(right, 0.35).addScaledVector(UP, 0.2);
    const aimPt = game.cameraRig?.aimPoint ? game.cameraRig.aimPoint(260, new THREE.Vector3()) : chest.clone().addScaledVector(aimDir, 260);
    const dir = aimPt.clone().sub(hand);
    if (dir.lengthSq() < 1) dir.copy(aimDir);
    dir.normalize();
    hero.facing = Math.atan2(dir.x, dir.z);
    this.throwT = 0.3;
    const hit = game.damageRay(hand, dir, 260, 900, { kind: 'electric', fromHero: true, radius: 3, impulse: 2500 });
    const end = hit ? hit.point.clone() : hand.clone().addScaledVector(dir, 260);
    this.fx?.bolts.fire(hand, end, { life: 0.35, width: 0.16, jag: 0.06, branches: 3 });
    game.fx?.flash(end, VOLT_ENERGY, 70, 30, 0.3);
    game.fx?.flash(hand, VOLT_ENERGY, 20, 8, 0.15);
    game.fx?.burst(end, { count: 36, color: VOLT_ENERGY, speed: 15, life: 0.5, size: 0.4 });
    game.fx?.burst(end, { count: 12, color: 0xffffff, speed: 22, life: 0.25, size: 0.3 });
    if (hit) game.fx?.shockwave(end, 6, VOLT_ENERGY, 0.35);
    this._sound('zap', { position: end, volume: 1 });
    // chain lightning to up to 3 NPCs around the impact
    const chain = this._targets(end, 10).slice(0, 3);
    let from = end;
    for (const t of chain) {
      const tp = t.position.clone().setY(t.position.y + 1);
      this.fx?.bolts.fire(from, tp, { life: 0.3, width: 0.08, jag: 0.15, branches: 0 });
      game.damage(tp, 1.5, 300, { kind: 'electric', fromHero: true, impulse: 400 });
      from = tp;
    }
  }

  // ---------------------------------------------------------------------------
  // A3 Speed Focus (slow time)

  _startFocus() {
    if (this.hero.energy <= 0) return;
    this.focusing = true;
    if (this.fx && !this.fx.overlay) this.fx.overlay = new FocusOverlay();
    this._sound('whoosh', { volume: 0.7, pitch: 0.5 });
  }

  _holdFocus(dt) {
    if (!this.focusing) return;
    this.hero.energy -= FOCUS_DRAIN * dt;
    if (this.hero.energy <= 0) {
      this.hero.energy = 0;
      this._endFocus(false);
    }
  }

  /** Give timeScale back: 1, and make sure a hit-stop started during focus doesn't restore the slow value. */
  _restoreTime() {
    const game = this.game;
    this._tsOwned = false;
    if (game._hitStopActive) game._hitStopPrev = 1;
    else game.timeScale = 1;
  }

  _endFocus(immediate) {
    if (this.focusing) this._sound('whoosh', { volume: 0.5, pitch: 1.6 });
    this.focusing = false;
    if (immediate) {
      this.focusLevel = 0;
      this._restoreTime();
      this.game.timeScale = 1;
      this.fx?.overlay?.set(0);
    }
  }

  // ---------------------------------------------------------------------------
  // A4 Vortex

  _startVortex() {
    const hero = this.hero;
    this.lunge = null;
    this.mode = 'vortex';
    const center = hero.position.clone();
    this.vortex = { t: 0, center, phi: Math.atan2(-1, 0), npcT: 0, sparkT: 0 };
    hero.invulnerable = true;
    this._sound('whoosh', { position: center, volume: 1, pitch: 0.7 });
    this._windLoopVortex = (() => {
      try {
        return this.game.audio?.loop?.('wind', { position: center, volume: 0.9 });
      } catch {
        return null;
      }
    })();
  }

  _updateVortex(dt) {
    const V = this.vortex;
    const game = this.game;
    V.t += dt;
    const wdt = dt * (game.timeScale ?? 1);
    const c = V.center;
    const R = 20;
    const spin = Math.min(V.t / 0.6, 1);
    let list = [];
    try {
      list = game.physics.dynamicsInRadius(c, R + 4);
    } catch {
      /* ignore */
    }
    for (const e of list) {
      if (e.userData?.type === 'hero') continue;
      const t = e.body.translation();
      const rx = t.x - c.x,
        rz = t.z - c.z;
      const r = Math.max(Math.hypot(rx, rz), 0.5);
      if (r > R) continue;
      const fall = 1 - r / R;
      const tx = -rz / r,
        tz = rx / r; // CCW, same as the runner
      const vt = (6 + 26 * fall) * spin;
      const vr = -(r - 5) * 1.3 * spin;
      const h = t.y - c.y;
      const vy = h < 22 ? (4 + 12 * fall) * spin : -2;
      const lv = e.body.linvel();
      const k = Math.min(1, 4 * wdt);
      const mass = e.body.mass?.() ?? 100;
      const m = mass * Math.min(1, 2500 / Math.max(mass, 1));
      e.body.wakeUp();
      e.body.applyImpulse(
        {
          x: (tx * vt + (rx / r) * vr - lv.x) * k * m,
          y: (vy - lv.y) * k * m,
          z: (tz * vt + (rz / r) * vr - lv.z) * k * m,
        },
        true,
      );
      if (Math.random() < 0.05) e.body.applyTorqueImpulse({ x: (Math.random() - 0.5) * m, y: m * 0.5, z: (Math.random() - 0.5) * m }, true);
    }
    V.npcT -= dt;
    if (V.npcT <= 0) {
      V.npcT = 0.4;
      if (this._targets(c, 14).length) game.damage(c.clone().setY(c.y + 1), 14, 10, { kind: 'impact', fromHero: true, impulse: 0, direction: UP.clone() });
    }
    V.sparkT -= dt;
    if (V.sparkT <= 0) {
      V.sparkT = 0.05;
      game.fx?.burst(_p.copy(this.hero.position).setY(this.hero.position.y + 0.8), { count: 3, color: VOLT_ENERGY, speed: 4, life: 0.4, size: 0.3, gravity: -6 });
      if (Math.random() < 0.25) game.fx?.dust(_p.set(c.x + (Math.random() - 0.5) * 10, c.y, c.z + (Math.random() - 0.5) * 10), 3, 1);
    }
    if (Math.random() < dt * 6 && this.fx) {
      const a = Math.random() * Math.PI * 2;
      const h = 3 + Math.random() * 16;
      const r1 = 2 + h * 0.3;
      this.fx.bolts.fire(
        new THREE.Vector3(c.x + Math.cos(a) * r1, c.y + h, c.z + Math.sin(a) * r1),
        new THREE.Vector3(c.x + Math.cos(a + 1.2) * r1, c.y + h + (Math.random() - 0.5) * 4, c.z + Math.sin(a + 1.2) * r1),
        { life: 0.15, width: 0.06, jag: 0.2, branches: 0 },
      );
    }
    if (V.t >= VORTEX_TIME) this._endVortex(true);
  }

  _endVortex(release) {
    const V = this.vortex;
    if (!V) return;
    const game = this.game;
    this.vortex = null;
    this.vortexFade = 1;
    this._vortexCenter = V.center.clone();
    if (this.mode === 'vortex') this.mode = 'run';
    this.hero.invulnerable = false;
    try {
      this._windLoopVortex?.stop?.();
    } catch {
      /* ignore */
    }
    this._windLoopVortex = null;
    if (!release) return;
    const c = V.center;
    let list = [];
    try {
      list = game.physics.dynamicsInRadius(c, 26);
    } catch {
      /* ignore */
    }
    for (const e of list) {
      if (e.userData?.type === 'hero') continue;
      const t = e.body.translation();
      _v.set(t.x - c.x, 0, t.z - c.z);
      const r = Math.max(_v.length(), 0.5);
      _v.divideScalar(r);
      const mass = e.body.mass?.() ?? 100;
      const m = mass * Math.min(1, 2500 / Math.max(mass, 1));
      const dv = 10 + 22 * (1 - r / 26);
      e.body.wakeUp();
      e.body.applyImpulse({ x: _v.x * dv * m, y: 6 * m, z: _v.z * dv * m }, true);
    }
    const cc = c.clone().setY(c.y + 1);
    game.damage(cc, 16, 250, { kind: 'impact', fromHero: true, impulse: 0 });
    game.fx?.shockwave(c, 26, VOLT_ENERGY, 0.7);
    game.fx?.shockwave(c, 16, 0xffffff, 0.45);
    game.fx?.flash(cc, VOLT_ENERGY, 80, 40, 0.4);
    game.fx?.dust(c, 10, 10);
    game.fx?.shake(0.8, 0.5);
    this._sound('sonic_boom', { position: c, volume: 1 });
    // exit the loop at speed, tangentially
    const pos = this.hero.position;
    _v.set(pos.x - c.x, 0, pos.z - c.z).normalize();
    this.vel.set(-_v.z * 35, 0, _v.x * 35);
  }

  // ---------------------------------------------------------------------------
  // animation, trail, camera (called from VoltModel.animate, i.e. after Hero has moved this frame)

  postAnimate(dt, s) {
    const hero = this.hero;
    const model = this.model;
    const game = this.game;
    if (!model) return;
    // expose the true velocity to UI/NPCs (Hero only saw the last sub-step); a zeroed velocity = respawn
    if (hero.velocity.lengthSq() === 0 && this._chunkNonZero) this.vel.set(0, 0, 0);
    hero.velocity.copy(this.vel);
    this._set.copy(this.vel);
    if (hero.grounded && !this._wasGrounded) this._landed(-(this._fallVy ?? 0));
    this._wasGrounded = hero.grounded;
    const p = model.parts;
    const g = model.group;
    const speed = this.mode === 'vortex' ? VORTEX_R * VORTEX_W : this.speed;
    const lerp = (o, prop, v, k = 14) => {
      o.rotation[prop] += (v - o.rotation[prop]) * (1 - Math.exp(-dt * k));
    };

    // bank into turns: atan(lateral accel / g)
    let dyaw = hero.facing - this.prevFacing;
    dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
    this.prevFacing = hero.facing;
    const yawRate = dt > 0 ? dyaw / dt : 0;
    const bankTarget = (s.grounded || this.mode === 'vortex') && speed > 10 ? -clamp(Math.atan((yawRate * speed) / 9.81) * 0.6, -0.7, 0.7) : 0;
    this.bank += (bankTarget - this.bank) * (1 - Math.exp(-dt * 8));
    g.rotation.z = this.bank;

    if (this.mode === 'wall') {
      lerp(g, 'x', -1.3, 12);
      this.phase += dt * 30;
      const sw = Math.sin(this.phase) * 1.0;
      p.legL.rotation.x = -sw - 0.3;
      p.legR.rotation.x = sw - 0.3;
      p.shinL.rotation.x = Math.max(0, Math.cos(this.phase)) * 1.4;
      p.shinR.rotation.x = Math.max(0, -Math.cos(this.phase)) * 1.4;
      p.armL.rotation.x = p.armR.rotation.x = 1.0;
      p.hips.rotation.x = 0.3;
      p.neck.rotation.x = -0.6;
    } else {
      g.rotation.x += (0 - g.rotation.x) * (1 - Math.exp(-dt * 10));
      if ((s.grounded || this.mode === 'vortex') && speed > 14) {
        const lean = Math.min((speed - 14) / 60, 1);
        p.hips.rotation.x = 0.3 + 0.45 * lean;
        p.neck.rotation.x = -(0.25 + 0.4 * lean);
        p.armL.rotation.x = p.armR.rotation.x = 0.9 + 0.5 * lean;
        p.armL.rotation.z = -0.2;
        p.armR.rotation.z = 0.2;
        p.foreL.rotation.x = p.foreR.rotation.x = -0.15;
      }
    }
    if (this.flurry || this.lunge) {
      const alt = (this.flurry?.hits ?? 0) % 2 === 0;
      p.armR.rotation.x = alt ? -1.6 : -0.3;
      p.armL.rotation.x = alt ? -0.3 : -1.6;
      p.foreL.rotation.x = p.foreR.rotation.x = 0;
      p.armL.rotation.z = p.armR.rotation.z = 0;
      p.hips.rotation.x = 0.25;
    } else if (this.throwT > 0) {
      const k = this.throwT / 0.3;
      p.armR.rotation.x = k > 0.6 ? -2.6 : -1.5;
      p.armR.rotation.z = 0.2;
      p.foreR.rotation.x = 0;
    }

    // glow
    const glow = model.materials.glow;
    if (glow) glow.emissiveIntensity = 1.8 + Math.min(speed / 50, 2.5) + (this.focusing ? 1 : 0) + Math.random() * 0.3;

    this._wake(dt);

    // FX
    const fx = this.fx;
    if (fx) {
      const cam = game.camera.position;
      if (speed > 14 || this.mode === 'wall' || this.lunge) {
        const strength = this.mode === 'vortex' ? 1 : clamp((speed - 10) / 50, 0.25, 1);
        fx.trail.push(_p.copy(hero.position).setY(hero.position.y + (this.mode === 'wall' ? 0.6 : 0.95)), this.time, strength);
      }
      fx.trail.update(this.time, cam);
      this.afterT -= dt;
      if (fx.after && (speed > 55 || this.mode === 'wall') && this.afterT <= 0) {
        this.afterT = game.quality === 'low' ? 0.08 : 0.05;
        fx.after.spawn(0.35, 0.25);
      }
      fx.after?.update(dt);
      fx.bolts.update(dt, cam);
      if (!this.vortex && this.vortexFade > 0) this.vortexFade = Math.max(0, this.vortexFade - dt * 2.5);
      const vInt = this.vortex ? Math.min(this.vortex.t / 0.5, 1) : this.vortexFade;
      fx.vortex.update(dt, this.vortex?.center ?? this._vortexCenter ?? hero.position, vInt);
      if (s.grounded && speed > 40 && Math.random() < dt * 20) {
        game.fx?.burst(_q.copy(hero.position).setY(hero.position.y + 0.15), { count: 2, color: VOLT_ENERGY, speed: 3, life: 0.25, size: 0.2, gravity: 2 });
      }
    }

    // camera: FOV kick + longer boom at speed, tighter FOV while focusing
    const rig = game.cameraRig;
    if (rig) {
      const f = clamp((speed - 12) / 108, 0, 1);
      const kick = f * 22 - this.focusLevel * 8;
      if (kick > 0) rig.fovKick = Math.max(rig.fovKick, kick);
      else if (this.focusLevel > 0) rig.fovKick = kick;
      const wantDist = this.baseDistance + f * 3.5 + (this.vortex || this.vortexFade > 0.5 ? 7 : 0);
      rig.distance += (wantDist - rig.distance) * (1 - Math.exp(-dt * 3));
    }

    // wind loop
    try {
      if (!this.windLoop && game.audio?.loop) this.windLoop = game.audio.loop('wind', { volume: 0 });
      this.windLoop?.setVolume?.(Math.min(speed / 120, 1) * 0.6);
      this.windLoop?.setPitch?.((0.6 + Math.min(speed / 120, 1)) * (this.focusing ? 0.5 : 1));
    } catch {
      /* ignore */
    }
  }

  _landed(impact) {
    const game = this.game;
    const hero = this.hero;
    if (impact > 30) {
      const power = (80 * impact * impact) / 2000;
      game.damage(hero.position.clone(), Math.min(2 + impact * 0.15, 12), power, { kind: 'impact', source: 'hero', fromHero: true });
      game.fx?.shake(Math.min(impact / 40, 1.2), 0.35);
      game.fx?.burst(hero.position.clone().setY(hero.position.y + 0.2), { count: 20, color: VOLT_ENERGY, speed: 8, life: 0.4, size: 0.3 });
    }
  }

  onDamaged(amount, source) {
    // a speedster dodges a fraction of what he sees coming — more so while time is slowed
    if (this.focusing) return amount * 0.5;
    return this.speed > 60 && source?.kind !== 'explosive' ? amount * 0.7 : amount;
  }

  dispose() {
    this.focusing = false;
    this.focusLevel = 0;
    this._restoreTime();
    this.game.timeScale = 1;
    this.vortex = null;
    this.flurry = null;
    this.lunge = null;
    try {
      this._windLoopVortex?.stop?.();
      this.windLoop?.stop?.();
    } catch {
      /* ignore */
    }
    this._offDied?.();
    const hero = this.hero;
    if (hero.moveOverride === this._moveFn) hero.moveOverride = null;
    hero.ghost = false;
    hero.invulnerable = false;
    const rig = this.game.cameraRig;
    if (rig) {
      rig.distance = this.baseDistance;
      rig.fovKick = 0;
    }
    if (this.fx) {
      this.fx.trail.dispose();
      this.fx.after?.dispose();
      this.fx.bolts.dispose();
      this.fx.vortex.dispose();
      this.fx.overlay?.dispose();
      this.fx = null;
    }
    if (this.model) this.model.volt = null;
  }
}

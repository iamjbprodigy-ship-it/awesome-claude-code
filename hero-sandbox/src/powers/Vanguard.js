import * as THREE from 'three';
import { PowerSet } from './PowerSet.js';
import { VanguardModel } from './vanguard/VanguardModel.js';
import { Flight } from './vanguard/Flight.js';
import { Projectiles } from './vanguard/Projectiles.js';
import { Shield } from './vanguard/Shield.js';
import { Unibeam } from './vanguard/Unibeam.js';
import { HUD } from './vanguard/HUD.js';
import { G } from '../core/Physics.js';

/**
 * VANGUARD — an original genius engineer in a gunmetal/teal powered suit.
 *
 * Flight: thrust-vectored momentum flight (see vanguard/Flight.js). Take off with the Fly toggle,
 *         by holding Jump in the air, or by tapping Jump again mid-jump. Sprint = afterburner (~160 m/s).
 * A1 Repulsor    tap/hold  alternating palm bolts (240 m/s, power 420, r 2.2 m), 0.16 s refire, 2 energy/shot
 * A2 Swarm       tap       8 homing micro-missiles from shoulder pods, lock ≤8 targets within 150 m (cone ±37°),
 *                          falls back to props near the aim point, then a spread around it. Power 3000, r 6 m.
 * A3 Aegis       hold      hex bubble: absorbs + reflects all damage (×1.5 back along the incoming line),
 *                          16 energy/s; release = push shockwave (r 7–12 m, scales with hold time & absorbed dmg)
 * A4 Overdrive   hold      0.4 s spin-up then ≤3 s chest beam: damageRay 15×/s power 3500 r 3 m + piercing
 *                          follow-up ray (2000) — carves through buildings. Brakes to hover, recoil, shake.
 */
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _right = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const _o = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

const LOCK_RANGE = 150;
const LOCK_COS = Math.cos((37 * Math.PI) / 180);
const MISSILES_PER_VOLLEY = 8;
const REPULSOR_REFIRE = 0.16;

export class Vanguard extends PowerSet {
  static id = 'vanguard';
  static displayName = 'Vanguard';
  static tagline = 'Genius in a flying weapons platform';
  static description =
    'A self-built powered suit: thrust-vectored flight with real momentum and a 160 m/s afterburner, palm repulsors, ' +
    'homing micro-missile swarms, a reflective hex shield and an Overdrive chest beam that cuts through city blocks.';
  static color = '#17a3a0';
  static ratings = { strength: 3, speed: 4, durability: 4, range: 5 };

  constructor(game, hero) {
    super(game, hero);
    this.model = null;
    this.flight = new Flight(this);
    this.projectiles = new Projectiles(game, hero);
    this.shield = new Shield(game, hero, this);
    this.unibeam = new Unibeam(game, hero, this);
    this.hud = new HUD(game);
    this.hand = 0;
    this.repT = 0;
    this.hudRecoil = 0;
    this.jumpHold = 0;
    this.scanT = 0;
    this.candidates = [];
    this.wrappers = new WeakMap();
    this.missileQueue = [];
    this.thrLoop = null;
    this.trailT = 0;

    this.abilities = [
      {
        id: 'repulsor',
        label: 'Repulsor',
        icon: '✋',
        cooldown: 0.1,
        energy: 2,
        hold: true,
        onPress: () => this.fireRepulsor(),
        onHold: (dt) => {
          this.repT -= dt;
          if (this.repT <= 0 && hero.energy >= 2) {
            hero.energy -= 2;
            this.fireRepulsor();
          }
        },
      },
      { id: 'swarm', label: 'Swarm', icon: '🚀', cooldown: 5, energy: 25, onPress: () => this.launchSwarm() },
      {
        id: 'aegis',
        label: 'Aegis',
        icon: '⬡',
        cooldown: 2.5,
        energy: 10,
        hold: true,
        onPress: () => this.shield.start(),
        onHold: (dt) => this.shield.hold(dt),
        onRelease: () => this.shield.release(),
      },
      {
        id: 'overdrive',
        label: 'Overdrive',
        icon: '✸',
        cooldown: 12,
        energy: 45,
        hold: true,
        onPress: () => this.unibeam.start(),
        onHold: (dt) => this.unibeam.hold(dt),
        onRelease: () => this.unibeam.stop(),
      },
    ];
  }

  get stats() {
    return {
      ...super.stats,
      maxHealth: 1400,
      maxEnergy: 120,
      energyRegen: 14,
      walkSpeed: 5.5,
      sprintSpeed: 12,
      jumpSpeed: 8,
      gravityScale: 2,
      canFly: true,
      flySpeed: 48,
      flyBoostSpeed: 160,
      airControl: 0.5,
      mass: 350,
      scale: 1.05,
      damageResist: 0.5,
      fallDamage: false,
      landingImpactThreshold: 30,
    };
  }

  buildModel() {
    this.model = new VanguardModel();
    return this.model;
  }

  // ------------------------------------------------------------------ A1
  fireRepulsor() {
    const g = this.game;
    const h = this.hero;
    this.repT = REPULSOR_REFIRE;
    this.hand ^= 1;
    const aim = g.cameraRig.aimDirection(_a);
    const yaw = g.cameraRig.yaw;
    _right.set(Math.cos(yaw), 0, -Math.sin(yaw)); // camera right
    // model faces away from camera: its parts.armR (hand 1) sits on camera-left
    const side = this.hand === 1 ? -1 : 1;
    const from = h.chest(_b).addScaledVector(_right, side * 0.4 * h.scale).addScaledVector(aim, 0.8);
    from.y += 0.12;
    const target = g.cameraRig.aimPoint(420, _c);
    const dir = target.sub(from);
    if (dir.lengthSq() < 1) dir.copy(aim);
    dir.normalize();
    this.projectiles.fireBolt(from, dir, h.flying ? h.velocity : null);
    if (this.model) {
      this.model.vg[this.hand === 1 ? 'fireR' : 'fireL'] = 0.25;
      this.model.vg.aimUp = Math.asin(THREE.MathUtils.clamp(aim.y, -1, 1));
    }
    g.fx.burst(from, { count: 6, color: 0xbff8ff, speed: 5, life: 0.15, size: 0.35, dir, spread: 0.8, gravity: 0 });
    g.fx.flash(from, 0x7fe8ff, 10, 6, 0.06);
    g.audio.play('repulsor', { position: from, volume: 0.7, pitch: 0.95 + Math.random() * 0.1 });
    if (h.flying) h.velocity.addScaledVector(dir, -0.8);
    this.hudRecoil = 0.12;
  }

  // ------------------------------------------------------------------ A2
  _wrapNpc(n) {
    let w = this.wrappers.get(n);
    if (!w) {
      w = {
        key: n,
        pos: (out) => (n.position ? out.copy(n.position).setY(n.position.y + 1) : null),
        alive: () => n.alive !== false && !!n.position,
      };
      this.wrappers.set(n, w);
    }
    return w;
  }

  _wrapProp(entry) {
    let w = this.wrappers.get(entry);
    if (!w) {
      const phys = this.game.physics;
      w = {
        key: entry,
        pos: (out) => {
          const t = entry.body.translation();
          return out.set(t.x, t.y, t.z);
        },
        alive: () => phys.tracked.has(entry),
      };
      this.wrappers.set(entry, w);
    }
    return w;
  }

  _pointTarget(p) {
    const v = p.clone();
    return { key: v, pos: (out) => out.copy(v), alive: () => true };
  }

  /** NPC lock candidates in front of the camera, sorted by closeness to the crosshair. */
  _scanTargets() {
    const g = this.game;
    const h = this.hero;
    let list = [];
    try {
      list = g.npcs?.findTargets?.(h.position, LOCK_RANGE) ?? [];
    } catch {
      list = [];
    }
    const aim = g.cameraRig.aimDirection(_a);
    const chest = h.chest(_b);
    const scored = [];
    for (const t of list) {
      if (!t || t.alive === false || !t.position) continue;
      _c.copy(t.position).sub(chest);
      const d = _c.length();
      if (d < 2 || d > LOCK_RANGE) continue;
      const dot = _c.divideScalar(d).dot(aim);
      if (dot < LOCK_COS) continue;
      scored.push({ t, s: dot - d / 2000 });
    }
    scored.sort((x, y) => y.s - x.s);
    this.candidates = scored.slice(0, MISSILES_PER_VOLLEY).map((x) => this._wrapNpc(x.t));
  }

  launchSwarm() {
    const g = this.game;
    this._scanTargets();
    let targets = this.candidates.slice();
    const aimPoint = g.cameraRig.aimPoint(LOCK_RANGE * 1.5, new THREE.Vector3());
    if (!targets.length) {
      // fall back to loose props near the crosshair
      const props = g.physics
        .dynamicsInRadius(aimPoint, 18)
        .filter((e) => e.userData?.type === 'prop')
        .sort((a, b) => {
          const ta = a.body.translation();
          const tb = b.body.translation();
          return (
            aimPoint.distanceToSquared(_a.set(ta.x, ta.y, ta.z)) - aimPoint.distanceToSquared(_b.set(tb.x, tb.y, tb.z))
          );
        })
        .slice(0, 4);
      targets = props.map((e) => this._wrapProp(e));
    }
    const aim = g.cameraRig.aimDirection(new THREE.Vector3());
    const perpA = new THREE.Vector3().crossVectors(aim, UP);
    if (perpA.lengthSq() < 1e-4) perpA.set(1, 0, 0);
    perpA.normalize();
    const perpB = new THREE.Vector3().crossVectors(perpA, aim).normalize();
    for (let i = 0; i < MISSILES_PER_VOLLEY; i++) {
      let target;
      if (targets.length && (i < targets.length * 2 || this.candidates.length)) target = targets[i % targets.length];
      else {
        const a = (i / MISSILES_PER_VOLLEY) * Math.PI * 2 + Math.random() * 0.5;
        const r = 3 + Math.random() * 5;
        target = this._pointTarget(aimPoint.clone().addScaledVector(perpA, Math.cos(a) * r).addScaledVector(perpB, Math.sin(a) * r));
      }
      this.missileQueue.push({ t: i * 0.055, target, pod: i % 2 });
    }
    g.audio.play('zap', { position: this.hero.position, volume: 0.5, pitch: 2 });
  }

  _launchQueued(dt) {
    if (!this.missileQueue.length || !this.model) return;
    const h = this.hero;
    for (let i = this.missileQueue.length - 1; i >= 0; i--) {
      const q = this.missileQueue[i];
      q.t -= dt;
      if (q.t > 0) continue;
      this.missileQueue.splice(i, 1);
      const from = this.model.podWorld(q.pod, new THREE.Vector3());
      const out = _a.copy(from).sub(h.chest(_b)).setY(0);
      if (out.lengthSq() < 1e-4) out.set(1, 0, 0);
      out.normalize();
      const aim = this.game.cameraRig.aimDirection(_c);
      const dir = new THREE.Vector3().addScaledVector(UP, 1).addScaledVector(out, 0.55).addScaledVector(aim, 0.7).normalize();
      dir.x += (Math.random() - 0.5) * 0.3;
      dir.z += (Math.random() - 0.5) * 0.3;
      dir.normalize();
      this.projectiles.fireMissile(from, dir, q.target, h.velocity);
      this.game.fx.burst(from, { count: 5, color: 0xdde6ee, speed: 3, life: 0.4, size: 0.5, gravity: -1 });
    }
  }

  // ------------------------------------------------------------------ frame
  update(dt) {
    const g = this.game;
    const h = this.hero;
    const input = g.input;
    const model = this.model;

    if (!h.alive) {
      if (this.shield.active) this.shield.active = false;
      this.unibeam.stop();
    }

    // take-off: hold Jump in the air, or tap Jump again mid-jump
    if (!h.flying && h.alive) {
      if (!h.grounded && input.down('jump')) {
        this.jumpHold += dt;
        if (this.jumpHold > 0.25) h.setFlying(true);
      } else if (!input.down('jump')) this.jumpHold = 0;
      // second tap mid-jump: buffered so a quick tap just after take-off still counts,
      // but never while a coyote ground jump is still possible (Hero takes that one)
      if (!h.flying && !h.grounded && !h.canJump && h.airTime > 0.12 && input.buffered('jump')) {
        // falling and about to land: leave the press for the hop on landing instead of taking off
        const landing = h.velocity.y < 0 && g.physics.raycast(_o.copy(h.position).setY(h.position.y + 0.2), _down, 1.4, G.STATIC, h.body);
        if (!landing) {
          input.consume('jump');
          h.setFlying(true);
        }
      }
    }
    if (h.flying && !this.flight.engaged) this.flight.engage();
    else if (!h.flying && this.flight.engaged) this.flight.disengage();
    this.flight.brake = this.unibeam.firing ? 0.85 : this.shield.active ? 0.4 : 0;
    h.speedMultiplier = this.unibeam.active ? 0.12 : this.shield.active ? 0.5 : 1;
    if (!this.flight.engaged) {
      const rig = g.cameraRig;
      rig.distance += (this.flight.baseDistance - rig.distance) * (1 - Math.exp(-dt * 2));
    }

    // model state
    if (model) {
      const mv = model.vg;
      const engaged = this.flight.engaged;
      const fallingThrust = !h.grounded && input.down('jump') ? 0.6 : 0;
      mv.thrust = engaged ? this.flight.thrust : fallingThrust;
      mv.palmThrust = engaged ? this.flight.thrust * (this.flight.boosting ? 0.9 : 0.6) : fallingThrust * 0.6;
      mv.pitch = this.flight.pitch;
      mv.roll = this.flight.roll;
      mv.shield = this.shield.active;
      if (input.down('a1')) mv.aimUp = Math.asin(THREE.MathUtils.clamp(g.cameraRig.aimDirection(_a).y, -1, 1));

      // afterburner trails
      const sp = h.velocity.length();
      if (engaged && this.flight.boosting && sp > 40) {
        this.trailT += dt;
        const every = g.quality === 'low' ? 0.03 : 0.015;
        while (this.trailT > every) {
          this.trailT -= every;
          for (const b of model.boots) {
            b.getWorldPosition(_b);
            g.fx.burst(_b, { count: 1, color: 0x4fa8ff, speed: 0.2, life: 0.3, size: 0.22, gravity: 0 });
          }
        }
      }
    }

    // thruster loop
    const thr = model ? model.vg.thrust : 0;
    if (thr > 0.05 && !this.thrLoop) {
      try {
        this.thrLoop = g.audio.loop('thruster', { volume: 0, pitch: 1 });
      } catch {
        this.thrLoop = null;
      }
    }
    if (this.thrLoop) {
      this.thrLoop.setVolume?.(Math.min(thr * 0.55, 1));
      this.thrLoop.setPitch?.(0.6 + thr * 0.55);
    }

    // weapons
    if (this.unibeam.active && !input.down('a4') && !h.abilityState?.[3]?.active) this.unibeam.stop();
    this._launchQueued(dt);
    this.projectiles.update(dt * (g.timeScale ?? 1));
    this.shield.update(dt);

    // HUD
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.2;
      this._scanTargets();
    }
    this.hudRecoil = Math.max(0, this.hudRecoil - dt);
    const marks = [];
    const locked = this.projectiles.activeTargets();
    for (const t of locked) if (t.key && !(t.key instanceof THREE.Vector3)) marks.push({ target: t, locked: true });
    for (const t of this.candidates) if (!locked.has(t) && t.alive()) marks.push({ target: t, locked: false });
    this.hud.update(marks, {
      flying: h.flying,
      boost: this.flight.boosting,
      speed: h.velocity.length(),
      alt: h.position.y,
      charge: model ? model.vg.charge : 0,
      recoil: this.hudRecoil,
    });
  }

  onLand(impact) {
    const g = this.game;
    const h = this.hero;
    if (impact > 7 && this.model) this.model.vg.land = Math.min(0.35 + impact / 40, 1.1);
    if (impact > 7) {
      g.fx.dust(h.position, 2.5 + impact * 0.05, 5);
      g.audio.play('land_heavy', { position: h.position, volume: Math.min(impact / 30, 1) });
    }
    if (impact > 14) {
      g.fx.shockwave(h.position, 3 + impact * 0.15, 0x9fdcff, 0.4);
      g.fx.shake(Math.min(impact / 50, 0.8), 0.25);
    }
  }

  onDamaged(amount, source) {
    if (this.shield.active) return this.shield.absorb(amount, source);
    return amount;
  }

  dispose() {
    const h = this.hero;
    this.flight.dispose();
    this.unibeam.dispose();
    this.shield.dispose();
    this.projectiles.dispose();
    this.hud.dispose();
    try {
      this.thrLoop?.stop?.();
    } catch {
      /* audio stub */
    }
    this.thrLoop = null;
    this.missileQueue.length = 0;
    this.model?.dispose();
    h.speedMultiplier = 1;
    h.invulnerable = false;
    if (h.moveOverride) h.moveOverride = null;
  }
}

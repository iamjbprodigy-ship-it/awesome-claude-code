import * as THREE from 'three';
import { PowerSet } from './PowerSet.js';
import { G } from '../core/Physics.js';
import { TitanModel } from './titan/TitanModel.js';
import { TitanFx } from './titan/TitanFx.js';
import { GrabSystem } from './titan/GrabSystem.js';

/**
 * TITAN — rage-fuelled colossus. Obsidian skin split by molten veins that burn brighter the angrier he gets.
 *
 * Rage (0..100): + taking damage, landing hits, smashing buildings, killing; decays after ~4 s of calm.
 *   x1 -> x2.5 damage, up to +25% speed, +8% size, veins/eyes glow.
 *   Exposed as titan.rage / titan.rageMax and hero.extraMeter = {label:'RAGE', value, max, color}.
 *
 * Movement: walk 7 / sprint 18 (ground-shaking steps). JUMP: tap = hop, HOLD = charge leap (up to ~300 m along aim),
 *   steerable mid-air, crashes through walls, landing craters scale with impact speed.
 *
 * A1 Smash        3-hit combo: left hook, right hook, double-fist slam (ground-cracking cone). Club swing if holding a pole.
 * A2 Grab / Throw grab nearest car/debris/lamppost (<4 m) or rip a slab out of a wall/the road; tap again to throw at aim.
 * A3 Thunderclap  forward cone shockwave (impact): flips cars, shatters glass, flattens NPCs.
 * A4 Cataclysm    (needs RAGE >= 50 or 80 energy) roar, leap, meteor-slam: r=30 m, power 60 000, topples building bases.
 */
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();

const RAGE_COLOR = '#ff6a1a';

export class Titan extends PowerSet {
  static id = 'titan';
  static displayName = 'Titan';
  static tagline = 'The angrier he gets, the stronger he gets';
  static description =
    'A three-metre colossus of obsidian hide split by molten veins. Leaps kilometres, hurls cars, and claps hard enough to flatten a street. Rage makes him stronger, faster and bigger.';
  static color = '#ff6a1a';
  static ratings = { strength: 5, speed: 3, durability: 5, range: 2 };

  constructor(game, hero) {
    super(game, hero);
    this.rage = 0;
    this.rageMax = 100;
    this.lastRageGain = -10;
    this.fx = new TitanFx(game);
    this.grab = new GrabSystem(game, this);
    this.model = null;

    // combat state
    this.attack = null; // { type, t, ... }
    this.bufferedA1 = false;
    this.comboStep = 0;
    this.comboTimer = 0;
    this.hitStopLeft = 0;
    this.savedTimeScale = null;
    this.leap = null; // { phase:'charge'|'air', t, ... }
    this.cata = null; // { phase:'roar'|'rise'|'hang'|'slam', t }
    this.stepDist = 0;
    this.poseHold = null; // { pose, t }
    this.refundA4 = false;
    this.rig = game.cameraRig;
    this.camBase = { distance: this.rig?.distance ?? 7, height: this.rig?.height ?? 1.6 };
    this.rageBoostsBuilding = 0;

    this.abilities = [
      { id: 'smash', label: 'Smash', icon: '👊', cooldown: 0.28, energy: 0, onPress: () => this.pressSmash() },
      { id: 'grab', label: 'Grab', icon: '✊', cooldown: 0.35, energy: 0, onPress: () => this.pressGrab() },
      { id: 'clap', label: 'Clap', icon: '👏', cooldown: 4, energy: 25, onPress: () => this.pressClap() },
      { id: 'cataclysm', label: 'Cataclysm', icon: '☄', cooldown: 12, energy: 0, onPress: () => this.pressCataclysm() },
    ];

    // rage from the world reacting to us
    const ev = game.events;
    this.unsubs = [
      ev.on('building:collapsed', () => this.addRage(12)),
      ev.on('building:damaged', () => {
        if (game.time - this.rageBoostsBuilding > 0.4) {
          this.rageBoostsBuilding = game.time;
          this.addRage(1.5);
        }
      }),
      ev.on('npc:killed', () => this.addRage(2)),
    ];
    hero.extraMeter = { label: 'RAGE', value: 0, max: this.rageMax, color: RAGE_COLOR };
  }

  get stats() {
    return {
      maxHealth: 3000,
      maxEnergy: 100,
      energyRegen: 12,
      walkSpeed: 7,
      sprintSpeed: 18,
      jumpSpeed: 15,
      gravityScale: 2.0,
      canFly: false,
      flySpeed: 0,
      flyBoostSpeed: 0,
      airControl: 0.35,
      mass: 1000,
      scale: 1.7,
      damageResist: 0.6,
      fallDamage: false,
      landingImpactThreshold: 1e9, // Titan does his own (bigger) landing craters in onLand
    };
  }

  buildModel() {
    this.model = new TitanModel();
    return this.model;
  }

  // ======================================================================== rage
  get rage01() {
    return this.rage / this.rageMax;
  }
  get dmgMult() {
    return 1 + 1.5 * this.rage01;
  }
  addRage(n) {
    if (!(n > 0)) return;
    this.rage = Math.min(this.rageMax, this.rage + n);
    this.lastRageGain = this.game.time;
  }

  onDamaged(amount, _source) {
    this.addRage(Math.min(amount * 0.03, 25));
    return amount;
  }

  // ======================================================================== helpers
  sfx(name, pos, volume = 1, pitch = 1) {
    try {
      this.game.audio?.play?.(name, { position: pos ?? this.hero.position, volume, pitch });
    } catch (e) {
      /* audio optional */
    }
  }

  /** Horizontal forward (camera yaw). */
  fwd(out = _f) {
    return this.hero.forward(out);
  }

  hitStop(seconds = 0.07, scale = 0.05) {
    if (this.savedTimeScale == null) this.savedTimeScale = this.game.timeScale;
    this.game.timeScale = Math.min(this.game.timeScale, scale);
    this.hitStopLeft = Math.max(this.hitStopLeft, seconds);
  }

  endHitStop() {
    if (this.savedTimeScale != null) {
      this.game.timeScale = this.savedTimeScale;
      this.savedTimeScale = null;
    }
    this.hitStopLeft = 0;
  }

  /** Directional impulse on dynamics inside a cone. impulse is per 1000 kg (=> delta-v of impulse/1000 m/s). */
  pushCone(origin, dir, range, halfAngle, impulse, upBias = 0.35) {
    const cos = Math.cos(halfAngle);
    for (const e of this.game.physics.dynamicsInRadius(origin, range)) {
      if (e.body.isKinematic?.() || (this.grab.held && this.grab.held.body === e.body)) continue;
      const t = e.body.translation();
      _v.set(t.x - origin.x, t.y - origin.y, t.z - origin.z);
      const d = Math.max(_v.length(), 0.3);
      _v.multiplyScalar(1 / d);
      if (_v.dot(dir) < cos && d > 2) continue;
      _v2.copy(dir).multiplyScalar(0.7).addScaledVector(_v, 0.3);
      _v2.y += upBias;
      _v2.normalize();
      const k = (1 - d / range) * impulse * Math.min(e.body.mass() / 1000, 4);
      e.body.wakeUp();
      e.body.applyImpulse({ x: _v2.x * k, y: _v2.y * k, z: _v2.z * k }, true);
      e.body.applyTorqueImpulse({ x: (Math.random() - 0.5) * k * 0.4, y: (Math.random() - 0.5) * k * 0.2, z: (Math.random() - 0.5) * k * 0.4 }, true);
    }
  }

  groundAt(pos) {
    const hit = this.game.physics.raycast({ x: pos.x, y: pos.y + 2, z: pos.z }, { x: 0, y: -1, z: 0 }, 20, G.STATIC, this.hero.body);
    return hit ? hit.point : pos.clone();
  }

  setPose(pose, t) {
    this.poseHold = { pose, t };
  }

  busy() {
    return !!(this.leap?.phase === 'charge' || this.cata);
  }

  // ======================================================================== A1 Smash
  pressSmash() {
    if (this.cata || this.leap?.phase === 'charge') return;
    if (this.attack) {
      this.bufferedA1 = true;
      return;
    }
    this.startSmash();
  }

  startSmash() {
    const g = this.grab.held;
    if (g && g.club) {
      this.attack = { type: 'club', t: 0, hitAt: 0.14, dur: 0.42, done: false };
      return;
    }
    if (g) {
      // overhead slam of the carried object into the ground in front
      const v = this.fwd(_v).multiplyScalar(14);
      v.y = -28;
      this.grab.release(v.clone(), { mult: this.dmgMult * 1.3, spin: 1 });
      this.setPose('slamDown', 0.3);
      this.sfx('whoosh');
      return;
    }
    if (this.comboTimer <= 0) this.comboStep = 0;
    const step = this.comboStep;
    this.comboStep = (this.comboStep + 1) % 3;
    this.comboTimer = 1.0;
    if (step < 2) this.attack = { type: step === 0 ? 'hookL' : 'hookR', t: 0, hitAt: 0.09, dur: 0.3, done: false };
    else this.attack = { type: 'slam', t: 0, hitAt: 0.24, dur: 0.62, done: false };
  }

  updateAttack(dt) {
    const a = this.attack;
    if (!a) return;
    a.t += dt;
    const m = this.model;
    if (a.type === 'hookL' || a.type === 'hookR') {
      if (m) m.titanPose = a.type;
      if (!a.done && a.t >= a.hitAt) {
        a.done = true;
        this.doHook(a.type === 'hookR');
      }
    } else if (a.type === 'slam') {
      if (m) m.titanPose = a.t < a.hitAt ? 'slamUp' : 'slamDown';
      if (!a.done && a.t >= a.hitAt) {
        a.done = true;
        this.doSlam();
      }
    } else if (a.type === 'club') {
      if (m) m.titanPose = a.t < a.hitAt * 0.6 ? 'club' : 'clubSwing';
      if (!a.done && a.t >= a.hitAt) {
        a.done = true;
        this.doClub();
      }
    }
    if (a.t >= a.dur) {
      this.attack = null;
      if (this.bufferedA1) {
        this.bufferedA1 = false;
        this.startSmash();
      }
    }
  }

  doHook(right) {
    const game = this.game;
    const hero = this.hero;
    const f = this.fwd(_f);
    // aim slightly with camera pitch so you can punch things above/below
    const aim = hero.aimDir(_v2);
    const dir = f.clone();
    dir.y = THREE.MathUtils.clamp(aim.y, -0.5, 0.5);
    dir.normalize();
    const chest = hero.chest(new THREE.Vector3());
    _r.set(-f.z, 0, f.x).multiplyScalar(right ? 0.35 : -0.35);
    chest.add(_r);
    const reach = 3.2 * hero.scale;
    const hit = game.physics.raycast(chest, dir, reach, ~(G.HERO | G.SENSOR) & 0xffff, hero.body);
    const center = hit && hit.userData?.type !== 'ground' ? hit.point : chest.clone().addScaledVector(dir, reach * 0.7);
    const power = 1100 * this.dmgMult;
    const npcHit = (game.npcs?.findTargets?.(center, 2.8) ?? []).length > 0;
    const sideways = new THREE.Vector3(-f.z, 0, f.x).multiplyScalar(right ? -0.35 : 0.35);
    const pushDir = dir.clone().add(sideways).normalize();
    game.damage(center, 2.6, power, { kind: 'blunt', fromHero: true, direction: pushDir, impulse: 0 });
    this.pushCone(chest, pushDir, reach + 3, 0.7, 9000 * this.dmgMult, 0.4);
    const connected = !!(hit && hit.userData?.type !== 'ground') || npcHit;
    if (connected) {
      this.hitStop(0.07);
      game.fx.burst(center, { count: 16, color: 0xffc080, speed: 9, life: 0.35, size: 0.35, dir: pushDir, spread: 0.8 });
      game.fx.shake(0.35, 0.18);
      this.sfx('punch', center, 1, 0.75);
      this.addRage(3);
    } else {
      this.sfx('whoosh', center, 0.6, 0.7);
    }
    // a little lunge
    hero.velocity.addScaledVector(f, 4);
  }

  doSlam() {
    const game = this.game;
    const hero = this.hero;
    const f = this.fwd(_f).clone();
    const base = this.groundAt(hero.position.clone().addScaledVector(f, 2.2 * hero.scale));
    const mult = this.dmgMult;
    const pts = [
      [2.5, 3.2, 4200],
      [6, 3.6, 3000],
      [10, 4.2, 2000],
    ];
    for (const [d, r, p] of pts) {
      const c = hero.position.clone().addScaledVector(f, d * (hero.scale / 1.7));
      c.y = base.y + 0.5;
      game.damage(c, r, p * mult, { kind: 'impact', fromHero: true, direction: f.clone().setY(0.5).normalize(), impulse: 0 });
    }
    this.pushCone(base, f, 16, 0.6, 14000 * mult, 0.9);
    game.physics.explode(base, 5, 6000 * mult, 0.8);
    this.fx.coneCracks(base, f, 12 + 6 * this.rage01, 0.45, 5, 0.3);
    game.fx.shockwave(base, 9, 0xffb070, 0.45);
    game.fx.dust(base, 4, 6);
    game.fx.burst(base, { count: 40, color: 0x9a8f80, speed: 12, life: 0.9, size: 0.7, dir: new THREE.Vector3(0, 1, 0), spread: 1.2 });
    game.fx.burst(base, { count: 20, color: 0xff7a22, speed: 8, life: 0.5, size: 0.4 });
    game.fx.flash(base.clone().setY(base.y + 1.5), 0xff8a3a, 30, 20, 0.15);
    game.fx.shake(0.9, 0.35);
    this.hitStop(0.09);
    this.sfx('smash', base, 1.2, 0.8);
    this.addRage(6);
  }

  doClub() {
    const game = this.game;
    const hero = this.hero;
    const f = this.fwd(_f).clone();
    const chest = hero.chest(new THREE.Vector3());
    const r = new THREE.Vector3(-f.z, 0, f.x);
    const sweep = f.clone().addScaledVector(r, -0.4).normalize();
    const len = this.grab.held ? Math.max(this.grab.held.half.x, this.grab.held.half.y, this.grab.held.half.z) * 2 : 4;
    const reach = 2.5 * hero.scale + len * 0.6;
    const mult = this.dmgMult;
    let connected = false;
    for (const k of [0.45, 0.8]) {
      const c = chest.clone().addScaledVector(f, reach * k);
      if ((game.npcs?.findTargets?.(c, 3) ?? []).length) connected = true;
      game.damage(c, 3.2, 1800 * mult, { kind: 'blunt', fromHero: true, direction: sweep, impulse: 0 });
    }
    const hit = game.physics.raycast(chest, f, reach, ~(G.HERO | G.SENSOR) & 0xffff, hero.body);
    if (hit && hit.userData?.type !== 'ground' && (!this.grab.held || hit.userData?.entry?.body !== this.grab.held.body)) connected = true;
    this.pushCone(chest, sweep, reach + 4, 0.9, 16000 * mult, 0.6);
    if (connected) {
      this.hitStop(0.08);
      game.fx.shake(0.5, 0.2);
      this.sfx('smash', chest, 1, 1.1);
      this.addRage(4);
    } else this.sfx('whoosh', chest, 0.8, 0.6);
  }

  // ======================================================================== A2 Grab / Throw
  pressGrab() {
    if (this.cata) return;
    const game = this.game;
    const hero = this.hero;
    if (this.grab.holding) {
      this.throwHeld();
      return;
    }
    const f = this.fwd(_f).clone();
    const probe = hero.position.clone().addScaledVector(f, 1.6 * hero.scale);
    probe.y += 1;
    let item = this.grab.find(probe, 4 * (hero.scale / 1.7) + 1);
    if (!item) {
      // rip a chunk out of a wall in front...
      const chest = hero.chest(new THREE.Vector3());
      const hit = game.physics.raycast(chest, f, 3.5 * hero.scale, G.STATIC, hero.body);
      if (hit && hit.userData?.type !== 'ground') {
        game.damage(hit.point, 1.8, 2500 * this.dmgMult, { kind: 'blunt', fromHero: true, direction: f, impulse: 0 });
        game.fx.burst(hit.point, { count: 30, color: 0xb8b0a0, speed: 8, life: 0.8, size: 0.5, dir: hit.normal, spread: 0.9 });
        game.fx.dust(hit.point, 2, 3);
        this.sfx('crumble', hit.point, 1);
        // prefer real debris the Destruction system just produced
        item = this.grab.find(hit.point, 3.5);
        if (!item || (item.mass ?? 0) > 20000) item = this.grab.spawnChunk(hit.point, 'wall', hit.normal);
        this.addRage(2);
      } else if (hero.grounded) {
        // ...or tear a slab of road out of the ground
        const gp = this.groundAt(hero.position.clone().addScaledVector(f, 1.8 * hero.scale));
        game.damage(gp, 1.5, 800, { kind: 'blunt', fromHero: true, impulse: 0 });
        game.fx.dust(gp, 2, 3);
        game.fx.burst(gp, { count: 24, color: 0x55585e, speed: 7, life: 0.7, size: 0.4, dir: new THREE.Vector3(0, 1, 0), spread: 0.8 });
        this.fx.radialCracks(gp, 3, 5, 0.25);
        this.sfx('crumble', gp, 0.9, 0.8);
        item = this.grab.spawnChunk(gp, 'ground');
      }
    }
    if (item && this.grab.grab(item)) {
      this.sfx('crumble', hero.chest(new THREE.Vector3()), 0.5, 0.7);
      game.fx.shake(0.15, 0.15);
    }
  }

  throwHeld() {
    const hero = this.hero;
    const h = this.grab.held;
    if (!h) return;
    const mass = Math.max(h.mass ?? 1000, 20);
    // light things fly very fast, a 1.5 t car ~60 m/s, bigger slabs slower
    const speed = THREE.MathUtils.clamp(60 * Math.sqrt(1500 / mass), 18, 100) * (1 + 0.3 * this.rage01);
    const target = this.rig.aimPoint(500, new THREE.Vector3());
    const from = h.body?.isValid?.() ? new THREE.Vector3().copy(h.body.translation()) : hero.chest(new THREE.Vector3()).setY(hero.position.y + 3.5);
    const dir = target.sub(from).normalize();
    // gravity compensation for long throws
    const dist = Math.min(this.rig.camera.position.distanceTo(target), 300);
    dir.y += Math.min((9.81 * dist) / (2 * speed * speed), 0.35);
    dir.normalize();
    this.grab.release(dir.multiplyScalar(speed), { mult: this.dmgMult, spin: h.club ? 6 : 2 });
    this.setPose('clubSwing', 0.25);
    hero.facing = this.rig.yaw + Math.PI;
    this.sfx('whoosh', from, 1.2, mass > 800 ? 0.6 : 1);
    this.game.fx.shake(0.25, 0.15);
  }

  // ======================================================================== A3 Thunderclap
  pressClap() {
    if (this.cata) return;
    this.attack = null;
    this.bufferedA1 = false;
    this.clap = { t: 0, done: false };
  }

  updateClap(dt) {
    const c = this.clap;
    if (!c) return;
    c.t += dt;
    if (this.model) this.model.titanPose = c.t < 0.16 ? 'clapOpen' : 'clap';
    if (!c.done && c.t >= 0.16) {
      c.done = true;
      this.doClap();
    }
    if (c.t > 0.5) this.clap = null;
  }

  doClap() {
    const game = this.game;
    const hero = this.hero;
    const f = this.fwd(_f).clone();
    const aim = hero.aimDir(new THREE.Vector3());
    const dir = f.clone();
    dir.y = THREE.MathUtils.clamp(aim.y, -0.35, 0.35);
    dir.normalize();
    const origin = hero.chest(new THREE.Vector3()).addScaledVector(f, 1.4 * hero.scale);
    const mult = this.dmgMult;
    const steps = [
      [4, 3.2, 2600],
      [10, 5, 1900],
      [17, 7, 1300],
      [26, 9.5, 800],
    ];
    for (const [d, r, p] of steps) {
      const c = origin.clone().addScaledVector(dir, d);
      game.damage(c, r, p * mult, { kind: 'impact', fromHero: true, direction: dir, impulse: 0, shatter: true, shockwave: true });
    }
    this.pushCone(origin, dir, 36, 0.62, 24000 * mult, 0.45);
    // visuals
    for (let i = 0; i < 3; i++) this.fx.wave(origin.clone().addScaledVector(dir, i * 1.5), dir, 55 - i * 8, 0.55 + i * 0.08, 2 + i, 14 + i * 4);
    game.fx.flash(origin, 0xfff0d0, 60, 30, 0.12);
    game.fx.burst(origin, { count: 60, color: 0xfff2d8, speed: 40, life: 0.45, size: 0.4, dir, spread: 0.45 });
    for (const d of [6, 14, 22]) {
      const g = this.groundAt(origin.clone().addScaledVector(f, d));
      game.fx.dust(g, 3 + d * 0.15, 2);
    }
    game.fx.shake(1.0, 0.4);
    this.rig.fovKick = Math.max(this.rig.fovKick, 8);
    this.hitStop(0.06, 0.08);
    this.sfx('sonic_boom', origin, 1.3, 0.8);
    this.sfx('smash', origin, 0.8, 1.4);
    this.addRage(5);
  }

  // ======================================================================== A4 Cataclysm
  pressCataclysm() {
    if (this.cata) return;
    const hero = this.hero;
    let paid = false;
    if (this.rage >= 50) {
      this.rage -= 50;
      paid = true;
    } else if (hero.energy >= 80) {
      hero.energy -= 80;
      paid = true;
    }
    if (!paid) {
      this.refundA4 = true;
      this.sfx('ui_click', null, 0.6, 0.6);
      this.game.fx.burst(hero.chest(new THREE.Vector3()), { count: 10, color: 0xff3010, speed: 3, life: 0.4, size: 0.3 });
      return;
    }
    if (this.grab.holding) this.throwHeld();
    this.attack = null;
    this.clap = null;
    this.endLeap(false);
    hero.invulnerable = true;
    const airborne = !hero.grounded;
    this.cata = { phase: airborne ? 'hang' : 'roar', t: 0, peakY: hero.position.y };
    this.sfx('roar', null, 1.4, 0.75);
    hero.moveOverride = (dt) => this.cataMove(dt);
  }

  cataMove(dt) {
    const c = this.cata;
    const hero = this.hero;
    if (!c) {
      hero.moveOverride = null;
      return;
    }
    c.t += dt;
    const f = this.fwd(_f);
    const m = this.model;
    const g = -9.81 * 2;
    switch (c.phase) {
      case 'roar':
        if (m) m.titanPose = 'roar';
        hero.velocity.set(0, -2, 0);
        this.game.fx.shake(0.25, 0.1);
        this.model?.setRage(1);
        if (c.t > 0.45) {
          c.phase = 'rise';
          c.t = 0;
          hero.velocity.set(f.x * 6, 26, f.z * 6);
          this.game.fx.dust(hero.position, 4, 5);
          this.game.fx.shockwave(hero.position, 8, 0xffa060, 0.4);
          this.sfx('whoosh', null, 1, 0.6);
        }
        break;
      case 'rise':
        if (m) m.titanPose = 'slamUp';
        hero.velocity.y += g * dt;
        if (hero.velocity.y < 3 || c.t > 1.2) {
          c.phase = 'hang';
          c.t = 0;
        }
        break;
      case 'hang':
        if (m) m.titanPose = 'slamUp';
        hero.velocity.multiplyScalar(Math.exp(-dt * 8));
        if (c.t > 0.14) {
          c.phase = 'slam';
          c.t = 0;
          hero.velocity.set(f.x * 4, -70, f.z * 4);
          this.rig.fovKick = Math.max(this.rig.fovKick, 12);
        }
        break;
      case 'slam':
        if (m) m.titanPose = 'slamDown';
        hero.velocity.y = Math.min(hero.velocity.y + g * dt, -70);
        this.game.fx.burst(hero.chest(_v), { count: 3, color: 0xff7a22, speed: 2, life: 0.3, size: 0.6 });
        if ((hero.grounded && c.t > 0.02) || c.t > 4) this.cataImpact();
        break;
      default:
        break;
    }
  }

  cataImpact() {
    const game = this.game;
    const hero = this.hero;
    this.cata = null;
    hero.moveOverride = null;
    hero.invulnerable = false;
    hero.velocity.set(0, 0, 0);
    const p = this.groundAt(hero.position);
    const mult = 1 + 0.5 * this.rage01;
    game.damage(p.clone(), 30, 60000 * mult, { kind: 'impact', fromHero: true, impulse: 60000, ultimate: true });
    // knock out the bases of nearby buildings so they come down
    const blds = game.world?.buildings ?? [];
    for (const b of blds) {
      const bp = b.position,
        s = b.size;
      if (!bp || !s) continue;
      const cx = THREE.MathUtils.clamp(p.x, bp.x - s.x / 2, bp.x + s.x / 2);
      const cz = THREE.MathUtils.clamp(p.z, bp.z - s.z / 2, bp.z + s.z / 2);
      const d = Math.hypot(cx - p.x, cz - p.z);
      if (d > 34) continue;
      const fall = 1 - d / 34;
      const base = new THREE.Vector3(cx, (bp.y ?? 0) + 2, cz);
      const dir = new THREE.Vector3(cx - p.x, 0.2, cz - p.z).normalize();
      game.damage(base, 7, (25000 + 30000 * fall) * mult, { kind: 'impact', fromHero: true, direction: dir, impulse: 0, structural: true });
    }
    this.pushCone(p, new THREE.Vector3(0, 1, 0), 40, Math.PI, 30000 * mult, 1.2);
    // visuals
    const q = game.quality;
    this.fx.radialCracks(p, 26, q === 'low' ? 9 : 14, 0.55);
    game.fx.shockwave(p, 18, 0xffc080, 0.5);
    game.fx.shockwave(p, 34, 0xff8a3a, 0.8);
    game.fx.shockwave(p, 50, 0xffffff, 1.1);
    const dustN = q === 'low' ? 10 : 18;
    for (let i = 0; i < dustN; i++) {
      const a = (i / dustN) * Math.PI * 2;
      const r = 6 + Math.random() * 18;
      game.fx.dust(new THREE.Vector3(p.x + Math.cos(a) * r, p.y + 1, p.z + Math.sin(a) * r), 6 + Math.random() * 4, 2);
    }
    game.fx.dust(p, 10, 6);
    game.fx.burst(p, { count: q === 'low' ? 80 : 160, color: 0x9a8f80, speed: 28, life: 1.6, size: 1.0, dir: new THREE.Vector3(0, 1, 0), spread: 1.4 });
    game.fx.burst(p, { count: 60, color: 0xff7a22, speed: 18, life: 0.8, size: 0.6 });
    game.fx.flash(p.clone().setY(p.y + 3), 0xff8a3a, 120, 80, 0.35);
    game.fx.shake(2.2, 1.0);
    this.rig.fovKick = Math.max(this.rig.fovKick, 18);
    this.hitStop(0.12, 0.05);
    this.sfx('explosion', p, 1.5, 0.6);
    this.sfx('land_heavy', p, 1.5, 0.6);
    this.sfx('crumble', p, 1.2, 0.8);
    this.setPose('slamDown', 0.45);
  }

  // ======================================================================== Charged leap
  updateLeap(dt) {
    const hero = this.hero;
    const input = this.game.input;
    // buffered press (~120 ms early still counts) + coyote time after walking off a ledge
    if (!this.leap && !this.cata && hero.canJump && !hero.moveOverride && input.buffered('jump')) {
      input.consume('jump');
      this.leap = { phase: 'charge', t: 0 };
      hero.moveOverride = (d) => this.leapMove(d);
      if (!hero.grounded) this.launchLeap(); // coyote: no time to crouch mid-air, just hop
    }
    if (this.leap?.phase === 'charge') {
      const l = this.leap;
      l.t += dt;
      const c = this.leapCharge;
      this.fx.charge(hero.position, l.t > 0.15 ? c : null);
      if (l.t > 0.15) {
        if (this.model) this.model.titanPose = 'charge';
        this.game.fx.shake(0.05 + c * 0.2, 0.1);
        if (Math.random() < dt * 20 * c) this.game.fx.burst(hero.position, { count: 3, color: 0x8a8378, speed: 3, life: 0.5, size: 0.5 });
      }
      if (!input.down('jump')) this.launchLeap();
    }
  }

  get leapCharge() {
    return this.leap?.phase === 'charge' ? Math.min(Math.max((this.leap.t - 0.15) / 1.0, 0), 1) : 0;
  }

  launchLeap() {
    const hero = this.hero;
    const l = this.leap;
    this.fx.charge(null, null);
    const f = this.fwd(_f);
    if (l.t < 0.18) {
      // tap = ordinary hop, keep walking momentum
      const input = this.game.input;
      _r.set(-f.z, 0, f.x);
      const sp = hero.stats.walkSpeed * hero.speedMultiplier;
      hero.velocity.set((f.x * input.move.y + _r.x * input.move.x) * sp, hero.stats.jumpSpeed, (f.z * input.move.y + _r.z * input.move.x) * sp);
      this.leap = null;
      hero.moveOverride = null;
      hero.grounded = false;
      hero._groundGrace = 0;
      this.game.events.emit('hero:jump', {});
      return;
    }
    const c = this.leapCharge;
    const range = 20 + 280 * c;
    const aim = hero.aimDir(_v);
    const elev = Math.asin(THREE.MathUtils.clamp(aim.y, -1, 1));
    const theta = THREE.MathUtils.clamp(Math.PI / 4 + elev * 1.2, 0.35, 1.4);
    const g = 9.81 * 2;
    const v = Math.min(Math.sqrt((range * g) / Math.max(Math.sin(2 * theta), 0.2)), 110);
    hero.velocity.set(f.x * Math.cos(theta) * v, Math.sin(theta) * v, f.z * Math.cos(theta) * v);
    hero.grounded = false;
    hero._groundGrace = 0;
    this.leap = { phase: 'air', t: 0, g, maxV: v };
    hero.facing = Math.atan2(f.x, f.z);
    const p = hero.position.clone();
    this.game.damage(p, 4 + 4 * c, 1500 + 3000 * c, { kind: 'impact', fromHero: true, impulse: 4000 + 8000 * c });
    this.game.fx.shockwave(p, 6 + 8 * c, 0xffb070, 0.4);
    this.game.fx.dust(p, 3 + 3 * c, 4);
    this.fx.radialCracks(p, 3 + 5 * c, 6, 0.3);
    this.game.fx.shake(0.4 + 0.6 * c, 0.3);
    this.sfx('land_heavy', p, 1, 0.8);
    this.sfx('whoosh', p, 1, 0.5);
    this.game.events.emit('hero:jump', { leap: true, charge: c });
  }

  leapMove(dt) {
    const hero = this.hero;
    const l = this.leap;
    if (!l) {
      hero.moveOverride = null;
      return;
    }
    if (l.phase === 'charge') {
      hero.velocity.x *= Math.exp(-dt * 10);
      hero.velocity.z *= Math.exp(-dt * 10);
      hero.velocity.y = -2;
      return;
    }
    // airborne: ballistic + gentle steering
    l.t += dt;
    const input = this.game.input;
    const f = this.fwd(_f);
    _r.set(-f.z, 0, f.x);
    const steer = 10;
    hero.velocity.x += (f.x * input.move.y + _r.x * input.move.x) * steer * dt;
    hero.velocity.z += (f.z * input.move.y + _r.z * input.move.x) * steer * dt;
    hero.velocity.y += -l.g * dt;
    const hv = Math.hypot(hero.velocity.x, hero.velocity.z);
    this.rig.fovKick = Math.max(this.rig.fovKick, Math.min(hv / 6, 14));
    if (this.model) this.model.titanPose = hero.velocity.y > 0 ? null : 'slamUp';
    // crash through walls
    const sp = hero.velocity.length();
    if (sp > 15) {
      _v.copy(hero.velocity).multiplyScalar(1 / sp);
      const chest = hero.chest(_v2);
      const hit = this.game.physics.raycast(chest, _v, sp * dt * 2 + 1.5 * hero.scale, G.STATIC, hero.body);
      if (hit && hit.userData?.type !== 'ground' && (l.lastWall ?? -1) < l.t - 0.15) {
        l.lastWall = l.t;
        this.game.damage(hit.point, 5, Math.min(sp * 200, 15000) * this.dmgMult, { kind: 'impact', fromHero: true, direction: _v.clone(), impulse: 0 });
        this.game.fx.burst(hit.point, { count: 30, color: 0xb8b0a0, speed: 12, life: 0.8, size: 0.6, dir: _v.clone(), spread: 0.8 });
        this.game.fx.shake(0.7, 0.3);
        this.hitStop(0.06);
        this.sfx('crumble', hit.point, 1.2);
        hero.velocity.multiplyScalar(0.7);
        this.addRage(4);
      }
    }
    if (hero.grounded && l.t > 0.12) this.endLeap(true);
    else if (l.t > 15) this.endLeap(false);
  }

  endLeap(_landed) {
    if (!this.leap) return;
    this.leap = null;
    this.fx.charge(null, null);
    if (this.hero.moveOverride && !this.cata) this.hero.moveOverride = null;
  }

  onLand(impact) {
    if (this.leap?.phase === 'air') this.endLeap(true);
    if (this.cata) return; // cataclysm handles its own impact
    if (impact < 18) {
      if (impact > 8) {
        this.game.fx.dust(this.hero.position, 2, 2);
        this.sfx('land_heavy', null, 0.5, 1.1);
      }
      return;
    }
    const game = this.game;
    const p = this.groundAt(this.hero.position);
    const radius = THREE.MathUtils.clamp(2 + impact * 0.18, 3, 14);
    const power = Math.min(6 * impact * impact, 30000) * this.dmgMult;
    game.damage(p.clone(), radius, power, { kind: 'impact', fromHero: true, impulse: power * 1.5 });
    this.fx.radialCracks(p, radius * 1.3, game.quality === 'low' ? 6 : 9, 0.3 + radius * 0.03);
    game.fx.shockwave(p, radius * 2.2, 0xffb070, 0.5);
    game.fx.dust(p, radius * 0.6, Math.min(4 + Math.round(radius / 2), 10));
    game.fx.burst(p, { count: Math.round(20 + radius * 6), color: 0x9a8f80, speed: 8 + radius, life: 1, size: 0.7, dir: new THREE.Vector3(0, 1, 0), spread: 1.3 });
    game.fx.shake(Math.min(impact / 35, 1.8), 0.5);
    this.hitStop(Math.min(0.04 + impact * 0.0012, 0.1));
    this.sfx('land_heavy', p, 1.4, 0.7);
    this.sfx('smash', p, 1, 0.6);
    this.addRage(Math.min(impact * 0.12, 8));
    this.setPose('slamDown', 0.3);
  }

  // ======================================================================== frame
  update(dt) {
    const hero = this.hero;
    const game = this.game;

    // hit-stop runs on real time and is always restored
    if (this.hitStopLeft > 0) {
      this.hitStopLeft -= dt;
      if (this.hitStopLeft <= 0) this.endHitStop();
    }
    if (this.refundA4) {
      this.refundA4 = false;
      if (hero.abilityState?.[3]) hero.abilityState[3].cooldownLeft = 0.3;
    }

    // rage decay + effects
    if (game.time - this.lastRageGain > 4) this.rage = Math.max(0, this.rage - 5 * dt);
    const r = this.rage01;
    if (!this.cata) hero.speedMultiplier = 1 + 0.25 * r;
    hero.heal(hero.stats.maxHealth * (0.02 + 0.04 * r) * dt); // regeneration
    const em = hero.extraMeter ?? (hero.extraMeter = { label: 'RAGE', max: this.rageMax, color: RAGE_COLOR });
    em.value = this.rage;
    em.max = this.rageMax;
    em.ready = this.rage >= 50;

    this.comboTimer -= dt;
    this.updateLeap(dt);
    this.updateAttack(dt);
    this.updateClap(dt);
    this.grab.update(dt);
    this.fx.update(dt);

    if (this.poseHold) {
      this.poseHold.t -= dt;
      if (this.model && !this.model.titanPose) this.model.titanPose = this.poseHold.pose;
      if (this.poseHold.t <= 0) this.poseHold = null;
    }
    if (this.model) {
      if (this.grab.holding && !this.model.titanPose && !this.attack) this.model.titanPose = this.grab.held.club ? 'club' : 'hold';
      this.model.setRage(this.cata ? 1 : r);
      const s = hero.scale * (1 + 0.08 * r);
      this.model.group.scale.setScalar(s);
    }

    // ground-shaking sprint footsteps
    const hv = Math.hypot(hero.velocity.x, hero.velocity.z);
    if (hero.grounded && hv > 3 && !hero.moveOverride) {
      this.stepDist += hv * dt;
      const stride = 1.2 * hero.scale;
      if (this.stepDist > stride) {
        this.stepDist = 0;
        if (hv > 11) {
          const p = hero.position;
          game.fx.shake(0.12 + 0.1 * r, 0.12);
          game.fx.dust(p, 1.2, 1);
          game.fx.burst(p, { count: 6, color: 0x8a8378, speed: 3, life: 0.5, size: 0.4, dir: new THREE.Vector3(0, 1, 0), spread: 1 });
          game.physics.explode(p, 4, 350, 0.6);
          this.sfx('land_heavy', p, 0.35, 1.3);
        } else this.sfx('land_heavy', hero.position, 0.12, 1.6);
      }
    }

    // camera: pull back when charging / leaping, a bit more when enraged
    if (this.rig) {
      const want = this.camBase.distance * (1 + 0.1 * r) + (this.leap?.phase === 'air' ? 3 : this.leap ? this.leapCharge * 1.5 : 0) + (this.cata ? 3 : 0);
      this.rig.distance += (want - this.rig.distance) * (1 - Math.exp(-dt * 3));
    }
  }

  dispose() {
    for (const u of this.unsubs ?? []) u?.();
    this.unsubs = [];
    this.endHitStop();
    if (this.game.timeScale < 0.5) this.game.timeScale = 1;
    try {
      this.grab.dispose();
    } catch (e) {
      /* ignore */
    }
    this.fx.dispose();
    const hero = this.hero;
    if (hero) {
      hero.moveOverride = null;
      hero.invulnerable = false;
      hero.speedMultiplier = 1;
      delete hero.extraMeter;
    }
    this.leap = null;
    this.cata = null;
    if (this.rig) {
      this.rig.distance = this.camBase.distance;
      this.rig.height = this.camBase.height;
      this.rig.fovKick = 0;
    }
    this.model?.dispose?.();
  }
}

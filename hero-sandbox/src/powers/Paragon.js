import * as THREE from 'three';
import { PowerSet } from './PowerSet.js';
import { G } from '../core/Physics.js';
import { ParagonModel } from './paragon/ParagonModel.js';
import { HitStop } from './paragon/HitStop.js';
import { Decals } from './paragon/Decals.js';

/**
 * PARAGON — solar-charged alien powerhouse (original character).
 *
 *  a1 Titanic Punch  (tap)  3-hit combo; auto-lunge to targets up to 14 m; 3rd hit = uppercut shockwave.
 *                           While carrying an object (interact), a1 THROWS it along the aim.
 *  a2 Heat Vision    (hold) twin converging eye beams, 'fire' damage ticks, scorch + molten glow.
 *  a3 Frost Breath   (hold) freezing cone (16 m), 'ice' damage + freeze/slow hints, pushes light props.
 *  a4 Solar Dive     (tap)  airborne/flying: charge then meteor-dive to the aim point (r 25 m, power 50 000);
 *                           grounded: Thunder Stomp (r 16 m + rolling shockwave rings).
 *  interact (E)             lift the nearest grabbable (cars, chunks) overhead; again to set it down.
 *  Passive: flight 40 m/s, boost 250 m/s with sonic boom past 170 m/s (scaled Mach 1), contrails,
 *           invulnerable to small-arms (< 40 dmg), heavy-landing craters, no fall damage.
 */
const AIM_MASK = ~(G.HERO | G.SENSOR) & 0xffff;
const SONIC = 170;
const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();

const PUNCH = [
  null,
  { power: 3500, radius: 1.6, impulse: 22000, wave: 6000, pose: 'punchR' },
  { power: 4200, radius: 1.8, impulse: 26000, wave: 8000, pose: 'punchL' },
  { power: 15000, radius: 3.0, impulse: 90000, wave: 30000, pose: 'uppercut' },
];

export class Paragon extends PowerSet {
  static id = 'paragon';
  static displayName = 'Paragon';
  static tagline = 'Solar-charged alien powerhouse';
  static description =
    'Born under a distant blue-white star and supercharged by ours. Flies past the sound barrier, ' +
    'shrugs off tank shells, punches through skyscrapers, melts steel with his eyes and freezes the street with a breath.';
  static color = '#1f4fd8';
  static ratings = { strength: 5, speed: 4, durability: 5, range: 4 };

  constructor(game, hero) {
    super(game, hero);
    this.q = { low: 0.5, medium: 0.75, high: 1 }[game.quality] ?? 0.75;
    this.hitStop = new HitStop(game);
    this.decals = new Decals(game, game.quality === 'low' ? 24 : 48);
    this.combo = 0;
    this.lastPunchT = -10;
    this.pending = null; // lunge-then-punch
    this.poseName = null;
    this.poseTimer = 0;
    this.heat = { active: false, t: 0, tick: 0, loop: null, starved: false, lastDecal: new THREE.Vector3(1e9, 0, 0), sparkT: 0 };
    this.frost = { active: false, t: 0, tick: 0, loop: null, starved: false, lastDecal: new THREE.Vector3(1e9, 0, 0) };
    this.dive = null;
    this.stomp = null;
    this.rings = []; // delayed shockwave damage rings
    this.held = null;
    this.thrown = [];
    this.fl = { cd: 0, supersonic: false, wakeT: 0, wind: null };
    this.savedDistance = game.cameraRig?.distance ?? 7;
    this.savedInvuln = false;
    this.invulnTimer = 0;
    this._warned = new Set();

    // heat-vision visuals
    this.beams = [game.fx.beam(0xff3d12, 0.05), game.fx.beam(0xff3d12, 0.05)];
    this.hitGlow = new THREE.Mesh(
      new THREE.SphereGeometry(1, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.hitGlow.visible = false;
    game.scene.add(this.hitGlow);

    this.abilities = [
      { id: 'punch', label: 'Titanic Punch', icon: '👊', cooldown: 0.24, energy: 0, onPress: () => this._punchPress() },
      {
        id: 'heat',
        label: 'Heat Vision',
        icon: '👁️',
        cooldown: 0.4,
        energy: 4,
        hold: true,
        onPress: () => this._heatStart(),
        onHold: (dt) => this._heatHold(dt),
        onRelease: () => this._heatStop(),
      },
      {
        id: 'frost',
        label: 'Frost Breath',
        icon: '❄️',
        cooldown: 0.4,
        energy: 4,
        hold: true,
        onPress: () => this._frostStart(),
        onHold: (dt) => this._frostHold(dt),
        onRelease: () => this._frostStop(),
      },
      { id: 'solar', label: 'Solar Dive', icon: '☄️', cooldown: 10, energy: 55, onPress: () => this._ultimate() },
    ];
  }

  get stats() {
    return {
      maxHealth: 2500,
      maxEnergy: 100,
      energyRegen: 13,
      walkSpeed: 7,
      sprintSpeed: 22,
      jumpSpeed: 17,
      gravityScale: 2.2,
      canFly: true,
      flySpeed: 40,
      flyBoostSpeed: 250,
      airControl: 0.85,
      mass: 120,
      scale: 1,
      damageResist: 0.85,
      fallDamage: false,
      landingImpactThreshold: 24,
    };
  }

  buildModel() {
    this.model = new ParagonModel();
    this.model.hero = this.hero;
    return this.model;
  }

  // ---------------------------------------------------------------- helpers
  _try(tag, fn) {
    try {
      return fn();
    } catch (e) {
      if (!this._warned.has(tag)) {
        this._warned.add(tag);
        console.warn(`[Paragon] ${tag} failed:`, e?.message ?? e);
      }
      return undefined;
    }
  }
  _sfx(name, opts = {}) {
    this._try('audio.play', () => this.game.audio?.play?.(name, opts));
  }
  _loop(name, opts = {}) {
    return this._try('audio.loop', () => this.game.audio?.loop?.(name, opts)) ?? null;
  }
  _stopLoop(h) {
    if (h) this._try('audio.stop', () => h.stop?.());
    return null;
  }
  _pose(name, t = 0.2) {
    this.poseName = name;
    this.poseTimer = Math.max(this.poseTimer, t);
  }
  _raycast(o, d, max) {
    return this.game.physics.raycast(o, d, max, AIM_MASK, this.hero.body);
  }
  _bodyOk(b) {
    if (!b) return false;
    try {
      return b.isValid ? b.isValid() : this.game.physics.world.bodies.contains(b.handle);
    } catch {
      return false;
    }
  }
  _aimFrom(origin, maxDist = 300, out = new THREE.Vector3()) {
    const p = this.game.cameraRig.aimPoint(maxDist, _c);
    out.copy(p).sub(origin);
    if (out.lengthSq() < 1e-4) this.hero.aimDir(out);
    return out.normalize();
  }
  _headPoint(out, ox = 0, oy = 0.015, oz = 0.12) {
    const head = this.model?.parts?.head;
    if (!head) return this.hero.chest(out).setY(this.hero.position.y + 1.7);
    head.updateWorldMatrix(true, false);
    return out.set(ox, oy, oz).applyMatrix4(head.matrixWorld);
  }
  _ownsMove() {
    return this.hero.moveOverride === this._moveFn;
  }
  _setMove(fn) {
    if (this.hero.moveOverride && !this._ownsMove()) return false;
    this._moveFn = fn;
    this.hero.moveOverride = fn;
    return true;
  }
  _clearMove() {
    if (this._ownsMove()) this.hero.moveOverride = null;
    this._moveFn = null;
  }

  // ---------------------------------------------------------------- a1 punch / throw
  _punchPress() {
    if (this.held) return this._throw();
    if (this.dive || this.stomp || this.pending) return;
    const g = this.game;
    if (g.time - this.lastPunchT > 0.9) this.combo = 0;
    this.combo = (this.combo % 3) + 1;
    this.lastPunchT = g.time;
    const chest = this.hero.chest(new THREE.Vector3());
    const dir = this._aimFrom(chest, 80, new THREE.Vector3());
    this._pose(PUNCH[this.combo].pose, 0.28);
    const hit = this._raycast(chest, dir, 18);
    if (hit && hit.distance > 3.2 && this._setMove((dt) => this._lungeMove(dt))) {
      // auto-aim lunge: close the distance, then strike
      this.pending = { dir, combo: this.combo, t: 0, start: this.hero.position.clone(), need: hit.distance - 2.4 };
      this._sfx('whoosh', { volume: 0.5, pitch: 1.3 });
      return;
    }
    this._strike(this.combo, dir);
  }

  _lungeMove(dt) {
    const p = this.pending;
    if (!p) return this._clearMove();
    const v = this.hero.velocity;
    v.copy(p.dir).multiplyScalar(38);
    if (!this.hero.flying && this.hero.grounded) v.y = Math.max(v.y, -2);
    p.t += dt;
  }

  _updatePending() {
    const p = this.pending;
    if (!p) return;
    this._pose(PUNCH[p.combo].pose, 0.1);
    const travelled = this.hero.position.distanceTo(p.start);
    if (travelled >= p.need || p.t >= 0.32) {
      this.pending = null;
      this._clearMove();
      this.hero.velocity.multiplyScalar(0.25);
      this._strike(p.combo, this._aimFrom(this.hero.chest(_a), 80, new THREE.Vector3()));
    }
  }

  _strike(combo, dir) {
    const g = this.game,
      fx = g.fx,
      P = PUNCH[combo];
    const o = this.hero.chest(new THREE.Vector3());
    this._pose(P.pose, 0.22);
    const hit = this._try('damageRay', () =>
      g.damageRay(o, dir, 3.6, P.power, { kind: 'blunt', fromHero: true, radius: P.radius, impulse: P.impulse, source: 'paragon' }),
    );
    const fist = hit ? hit.point.clone() : o.clone().addScaledVector(dir, 2.2);
    // air pressure wave in front of the fist: pushes debris/NPCs along the punch direction
    this._try('damage', () =>
      g.damage(_a.copy(fist).addScaledVector(dir, -1.2), combo === 3 ? 4.5 : 2.2, P.power * 0.12, {
        kind: 'blunt',
        fromHero: true,
        impulse: P.wave,
        direction: dir,
        noFx: true,
        source: 'paragon',
      }),
    );
    // shockwave puff along the punch
    fx.burst(fist, { count: Math.ceil((combo === 3 ? 40 : 14) * this.q), dir, speed: combo === 3 ? 26 : 14, spread: 0.6, color: 0xdfe9ff, life: 0.35, size: 0.45, gravity: 0 });
    if (hit) {
      const n = hit.normal ?? _b.copy(dir).negate();
      const t = hit.userData?.type;
      fx.burst(hit.point, { count: Math.ceil(24 * this.q), dir: n, speed: 12, spread: 1.2, color: 0xffd27a, life: 0.5, size: 0.35 });
      if (t === 'building' || t === 'ground' || t === 'debris' || !t) fx.dust(hit.point, combo === 3 ? 4 : 2, Math.ceil((combo === 3 ? 8 : 3) * this.q));
      if (combo === 3) {
        fx.shockwave(hit.point, 14, 0xfff0c0, 0.45);
        fx.flash(hit.point, 0xfff0d0, 60, 25, 0.15);
        fx.shake(0.9, 0.35);
        g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 8);
        this.hitStop.trigger(0.09, 0.03);
        this._sfx('smash', { position: hit.point, volume: 1 });
        if (t === 'building' || t === 'ground') this.decals.add(hit.point, n, 'crater', 1.4);
      } else {
        fx.shake(0.3, 0.15);
        this.hitStop.trigger(0.045, 0.12);
        this._sfx('punch', { position: hit.point, volume: 0.9, pitch: combo === 2 ? 0.9 : 1 });
      }
    } else {
      this._sfx('whoosh', { volume: 0.6, pitch: 1.4 });
      if (combo === 3) fx.shake(0.25, 0.15);
    }
  }

  // ---------------------------------------------------------------- a2 heat vision
  _heatStart() {
    const h = this.heat;
    h.active = true;
    h.t = 0;
    h.tick = 0;
    h.starved = false;
    h.loop = this._stopLoop(h.loop);
    h.loop = this._loop('beam', { volume: 0.7 });
    this._sfx('zap', { volume: 0.5, pitch: 0.6 });
  }

  _heatHold(dt) {
    const h = this.heat,
      g = this.game,
      fx = g.fx,
      hero = this.hero;
    if (!h.active) this._heatStart();
    h.t += dt;
    this._pose('beam', 0.15);
    hero.energy = Math.max(0, hero.energy - 20 * dt);
    if (hero.energy <= 0) h.starved = true;
    if (h.starved) {
      for (const b of this.beams) b.visible = false;
      this.hitGlow.visible = false;
      h.loop?.setVolume?.(0);
      return;
    }
    const e0 = this._headPoint(new THREE.Vector3(), -0.048, 0.015, 0.14);
    const e1 = this._headPoint(new THREE.Vector3(), 0.048, 0.015, 0.14);
    const mid = _a.copy(e0).add(e1).multiplyScalar(0.5);
    const dir = this._aimFrom(mid, 400, new THREE.Vector3());
    const hit = this._raycast(mid, dir, 400);
    const end = hit ? hit.point : _b.copy(mid).addScaledVector(dir, 400);
    const ramp = Math.min(h.t / 0.12, 1);
    const w = (0.035 + Math.random() * 0.02) * ramp + 0.005;
    this.beams[0].set(e0, end, w);
    this.beams[1].set(e1, end, w);
    for (const b of this.beams) b.visible = true;

    if (hit) {
      const n = hit.normal ?? _c.copy(dir).negate();
      this.hitGlow.visible = true;
      this.hitGlow.position.copy(hit.point);
      this.hitGlow.scale.setScalar((0.35 + Math.random() * 0.25) * ramp);
      // continuous sparks + molten drips
      fx.burst(hit.point, { count: Math.ceil(4 * this.q), dir: n, speed: 9, spread: 1.4, color: Math.random() < 0.5 ? 0xffb030 : 0xff5010, life: 0.45, size: 0.25 });
      h.tick -= dt;
      if (h.tick <= 0) {
        h.tick = 0.1;
        this._try('damage', () =>
          g.damage(hit.point, 1.3, 650, { kind: 'fire', fromHero: true, impulse: 150, direction: dir, ignite: true, source: 'paragon' }),
        );
        if (Math.random() < 0.5) fx.flash(hit.point, 0xff5a1a, 25, 14, 0.15);
        if (Math.random() < 0.3) fx.burst(hit.point, { count: 2, dir: UP, speed: 2, spread: 0.6, color: 0x553322, life: 1.2, size: 0.9, gravity: -2 });
      }
      if (hit.point.distanceToSquared(h.lastDecal) > 0.12) {
        const t = hit.userData?.type;
        if (t !== 'npc' && t !== 'prop') this.decals.add(hit.point, n, 'scorch', 0.35 + Math.random() * 0.15);
        h.lastDecal.copy(hit.point);
      }
    } else {
      this.hitGlow.visible = false;
    }
    // tiny glints at the eyes
    if (Math.random() < 0.5) fx.burst(e0, { count: 1, speed: 0.5, color: 0xff6020, life: 0.12, size: 0.18, gravity: 0 });
  }

  _heatStop() {
    const h = this.heat;
    h.active = false;
    for (const b of this.beams) b.visible = false;
    this.hitGlow.visible = false;
    h.loop = this._stopLoop(h.loop);
  }

  // ---------------------------------------------------------------- a3 frost breath
  _frostStart() {
    const f = this.frost;
    f.active = true;
    f.t = 0;
    f.tick = 0;
    f.starved = false;
    f.loop = this._stopLoop(f.loop);
    f.loop = this._loop('freeze', { volume: 0.7 });
  }

  _frostHold(dt) {
    const f = this.frost,
      g = this.game,
      fx = g.fx,
      hero = this.hero;
    if (!f.active) this._frostStart();
    f.t += dt;
    this._pose('breath', 0.15);
    hero.facing = g.cameraRig.yaw + Math.PI; // Hero only auto-faces aim for a1/a2
    hero.energy = Math.max(0, hero.energy - 16 * dt);
    if (hero.energy <= 0) f.starved = true;
    if (f.starved) {
      f.loop?.setVolume?.(0);
      return;
    }
    const mouth = this._headPoint(new THREE.Vector3(), 0, -0.07, 0.16);
    const dir = this._aimFrom(mouth, 60, new THREE.Vector3());
    const cols = [0xe6f7ff, 0xa8dcff, 0xffffff];
    fx.burst(mouth, { count: Math.ceil(8 * this.q), dir, speed: 24, spread: 0.3, color: cols[(Math.random() * 3) | 0], life: 0.65, size: 0.45, gravity: 1 });
    if (Math.random() < 0.7) fx.burst(mouth, { count: 1, dir, speed: 15, spread: 0.45, color: 0x5a86a8, life: 0.9, size: 1.3, gravity: 0.5 });

    f.tick -= dt;
    if (f.tick > 0) return;
    f.tick = 0.125;
    const RANGE = 16;
    const hit = this._raycast(mouth, dir, RANGE);
    const L = hit ? hit.distance : RANGE;
    for (const d of [2.5, 6, 10, 14]) {
      if (d > L + 1.5) break;
      const dd = Math.min(d, L);
      const r = 0.8 + dd * 0.22;
      const center = _a.copy(mouth).addScaledVector(dir, dd);
      this._try('damage', () =>
        g.damage(center.clone(), r, 90, { kind: 'ice', fromHero: true, impulse: 0, direction: dir, freeze: 2.5, slow: 0.35, noFx: true, source: 'paragon' }),
      );
      // directional gale: explode from behind the sample so the push follows the breath
      const push = 900 * (1 - dd / 18);
      this._try('explode', () => g.physics.explode(_b.copy(center).addScaledVector(dir, -r * 0.8), r * 1.8, push, 0.15));
    }
    if (hit) {
      const n = hit.normal ?? _c.copy(dir).negate();
      fx.burst(hit.point, { count: Math.ceil(6 * this.q), dir: n, speed: 4, spread: 1.5, color: 0xdff4ff, life: 0.8, size: 0.4, gravity: 2 });
      if (hit.point.distanceToSquared(f.lastDecal) > 0.5) {
        const t = hit.userData?.type;
        if (t !== 'npc') this.decals.add(hit.point, n, 'frost', 0.8 + Math.min(f.t, 2) * 0.4);
        f.lastDecal.copy(hit.point);
      }
    }
  }

  _frostStop() {
    const f = this.frost;
    f.active = false;
    f.loop = this._stopLoop(f.loop);
  }

  // ---------------------------------------------------------------- a4 solar dive / thunder stomp
  _ultimate() {
    if (this.dive || this.stomp) return;
    const hero = this.hero;
    if (this.held) this._drop();
    const airborne = hero.flying || (!hero.grounded && hero.airTime > 0.15);
    if (airborne) this._diveStart();
    else this._stompStart();
  }

  _diveStart() {
    if (!this._setMove((dt) => this._diveMove(dt))) return;
    this.pending = null;
    this.savedInvuln = this.hero.invulnerable;
    this.hero.invulnerable = true;
    this.dive = { phase: 'charge', t: 0, speed: 0, dir: new THREE.Vector3(), target: new THREE.Vector3(), prev: new THREE.Vector3(), expect: 0 };
    this._sfx('zap', { volume: 0.8, pitch: 0.5 });
  }

  _diveMove(dt) {
    const d = this.dive,
      hero = this.hero,
      g = this.game,
      fx = g.fx;
    if (!d) return this._clearMove();
    d.t += dt;
    if (d.phase === 'charge') {
      hero.velocity.multiplyScalar(Math.exp(-dt * 8));
      this._pose('charge', 0.1);
      this.model.eyeGlow = Math.max(this.model.eyeGlow, 0.7);
      const c = hero.chest(_a);
      const n = Math.ceil(6 * this.q);
      for (let i = 0; i < n; i++) {
        _b.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
        fx.burst(_c.copy(c).addScaledVector(_b, 3.5), { count: 1, dir: _b.negate(), speed: 11, spread: 0.05, color: 0xffd25a, life: 0.3, size: 0.35, gravity: 0 });
      }
      if (d.t >= 0.35) {
        // lock target along aim; force a downward component so it is a dive, not a climb
        const dir = hero.aimDir(d.dir);
        if (dir.y > -0.2) {
          dir.y = -0.35;
          dir.normalize();
        }
        const hit = this._raycast(hero.chest(_a), dir, 900);
        d.target.copy(hit ? hit.point : _a.addScaledVector(dir, 900));
        d.phase = 'dive';
        d.t = 0;
        d.speed = 70;
        d.prev.copy(hero.position);
        d.expect = 0;
        fx.shockwave(hero.position, 18, 0xffe7a0, 0.4);
        fx.flash(hero.chest(_a), 0xffd27a, 60, 30, 0.2);
        this._sfx('sonic_boom', { volume: 0.8 });
        g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 22);
      }
      return;
    }
    // dive phase: detect blocked movement from the last frame (hit a wall/roof)
    if (d.expect > 0.05) {
      const moved = hero.position.distanceTo(d.prev);
      if (moved < d.expect * 0.35) return this._meteorImpact(_a.copy(hero.chest(_b)).addScaledVector(d.dir, 1));
    }
    if (d.t > 5) return this._diveEnd();
    const toT = _a.copy(d.target).sub(hero.position);
    const dist = toT.length();
    // steer slightly toward target (homing)
    if (dist > 1) d.dir.lerp(toT.multiplyScalar(1 / dist), Math.min(dt * 4, 1)).normalize();
    d.speed = Math.min(d.speed + 420 * dt, 230);
    if (dist < d.speed * dt * 1.3 + 1) return this._meteorImpact(d.target.clone());
    hero.velocity.copy(d.dir).multiplyScalar(d.speed);
    d.prev.copy(hero.position);
    d.expect = d.speed * dt;
    this._pose('dive', 0.1);
    // fiery re-entry trail
    const back = _b.copy(d.dir).negate();
    const c = hero.chest(_c);
    fx.burst(c, { count: Math.ceil(6 * this.q), dir: back, speed: 30, spread: 0.25, color: Math.random() < 0.5 ? 0xffc040 : 0xffffff, life: 0.35, size: 0.6, gravity: 0 });
    fx.burst(c, { count: Math.ceil(2 * this.q), dir: back, speed: 10, spread: 0.6, color: 0xff6a1a, life: 0.6, size: 1.1, gravity: 0 });
    g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 18);
  }

  _meteorImpact(at) {
    const point = at.clone();
    const g = this.game,
      fx = g.fx,
      d = this.dive;
    if (!d || d.phase === 'done') return;
    d.phase = 'done';
    const dir = d.dir.clone();
    this._try('damage', () => g.damage(point, 25, 50000, { kind: 'impact', fromHero: true, direction: dir, impulse: 120000, source: 'paragon' }));
    fx.shockwave(point, 60, 0xffe2a0, 0.9);
    fx.shockwave(point, 35, 0xffffff, 0.5);
    fx.shockwave(point, 90, 0xffa040, 1.4);
    fx.flash(point, 0xfff0c0, 220, 140, 0.5);
    fx.dust(point, 9, Math.ceil(20 * this.q));
    fx.burst(point, { count: Math.ceil(140 * this.q), speed: 45, color: 0xffc040, life: 1.0, size: 0.8, dir: UP, spread: 1.5 });
    fx.burst(point, { count: Math.ceil(80 * this.q), speed: 25, color: 0x8a7a6a, life: 1.6, size: 0.9, gravity: 14, dir: UP, spread: 1.2 });
    fx.shake(1.8, 1.0);
    g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 15);
    this.hitStop.trigger(0.12, 0.03);
    this._sfx('explosion', { position: point, volume: 1 });
    this._sfx('sonic_boom', { position: point, volume: 1 });
    const gh = this._raycast(_a.copy(point).setY(point.y + 2), _b.set(0, -1, 0), 8);
    if (gh) this.decals.add(gh.point, gh.normal ?? UP, 'crater', 12);
    // rolling secondary rings
    this.rings.push({ t: 0.15, center: point.clone(), r: 32, power: 8000 }, { t: 0.32, center: point.clone(), r: 42, power: 3500 });
    this._diveEnd();
    this.hero.velocity.set(-dir.x * 4, 7, -dir.z * 4);
  }

  _diveEnd() {
    const hero = this.hero;
    this.dive = null;
    this._clearMove();
    if (hero.flying) hero.setFlying(false);
    this.invulnTimer = 0.4; // stay invulnerable through our own blast
  }

  _stompStart() {
    if (!this._setMove((dt) => this._stompMove(dt))) return;
    this.pending = null;
    this.stomp = { t: 0, done: false };
    this.hero.velocity.y = 7;
    this._sfx('whoosh', { volume: 0.7, pitch: 0.7 });
  }

  _stompMove(dt) {
    const s = this.stomp,
      hero = this.hero;
    if (!s) return this._clearMove();
    s.t += dt;
    hero.velocity.x *= Math.exp(-dt * 10);
    hero.velocity.z *= Math.exp(-dt * 10);
    if (!s.done) {
      this._pose('smash', 0.1);
      hero.velocity.y += -9.81 * 2.2 * dt;
      if (s.t > 0.22) {
        hero.velocity.y = -40; // slam down
        if (hero.grounded || s.t > 0.5) {
          s.done = true;
          this._stompImpact();
        }
      }
    } else {
      hero.velocity.y = Math.min(hero.velocity.y, 0) - 9.81 * dt;
      if (s.t > 0.75) {
        this.stomp = null;
        this._clearMove();
      }
    }
  }

  _stompImpact() {
    const g = this.game,
      fx = g.fx;
    const c = this.hero.position.clone();
    this._try('damage', () => g.damage(c, 16, 12000, { kind: 'impact', fromHero: true, impulse: 24000, source: 'paragon' }));
    this.rings.push({ t: 0.12, center: c.clone(), r: 10, power: 4000 }, { t: 0.26, center: c.clone(), r: 17, power: 2200 });
    fx.shockwave(c, 34, 0xffe2a0, 0.7);
    fx.shockwave(c, 18, 0xffffff, 0.4);
    fx.dust(c, 4, Math.ceil(10 * this.q));
    fx.burst(c, { count: Math.ceil(60 * this.q), dir: UP, speed: 16, spread: 1.3, color: 0x8a7a6a, life: 1.2, size: 0.7, gravity: 14 });
    fx.flash(_a.copy(c).setY(c.y + 1), 0xfff0d0, 80, 40, 0.25);
    fx.shake(1.1, 0.6);
    this.hitStop.trigger(0.08, 0.05);
    g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 10);
    this._sfx('smash', { position: c, volume: 1 });
    this._sfx('land_heavy', { position: c, volume: 1 });
    this.decals.add(_a.copy(c).setY(c.y + 0.02), UP, 'crater', 3.2);
  }

  _updateRings(dt) {
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.t -= dt;
      if (r.t > 0) continue;
      this.rings.splice(i, 1);
      const n = 8;
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        _a.set(r.center.x + Math.cos(a) * r.r, r.center.y + 0.5, r.center.z + Math.sin(a) * r.r);
        const dir = _b.set(Math.cos(a), 0.2, Math.sin(a)).normalize().clone();
        this._try('damage', () => this.game.damage(_a.clone(), 5, r.power, { kind: 'impact', fromHero: true, impulse: r.power * 2, direction: dir, noFx: true, source: 'paragon' }));
        this.game.fx.dust(_a, 2.5, Math.ceil(2 * this.q));
      }
      this.game.fx.shockwave(r.center, r.r * 2.2, 0xd8c8a8, 0.6);
    }
  }

  // ---------------------------------------------------------------- grab & throw
  _grab() {
    const dz = this.game.destruction;
    if (!dz?.findGrabbable) return;
    const item = this._try('findGrabbable', () => dz.findGrabbable(this.hero.chest(_a).clone(), 3.5));
    if (!item) return;
    this._try('grab', () => dz.grab?.(item));
    const body = item.entry?.body ?? item.body ?? null;
    let halfH = 0.8;
    const mesh = item.mesh ?? item.entry?.mesh;
    if (mesh && !mesh.isInstancedMesh) {
      this._try('bbox', () => {
        const s = new THREE.Box3().setFromObject(mesh).getSize(_b);
        if (Number.isFinite(s.y) && s.y > 0) halfH = s.y / 2;
      });
    }
    this.held = { item, body, mesh, mass: item.mass ?? (this._try('mass', () => body?.mass?.()) || 1000), halfH: THREE.MathUtils.clamp(halfH, 0.3, 3), t: 0 };
    this._sfx('whoosh', { volume: 0.6, pitch: 0.6 });
  }

  _heldPos(out) {
    const h = this.held;
    return out.copy(this.hero.position).setY(this.hero.position.y + 1.95 * this.hero.scale + h.halfH + 0.15 + Math.sin(h.t * 3) * 0.03);
  }

  _updateHeld(dt) {
    const h = this.held;
    h.t += dt;
    this._pose('lift', 0.1);
    const pos = this._heldPos(_a);
    _q.setFromAxisAngle(UP, this.model?.group?.rotation.y ?? 0);
    const dz = this.game.destruction;
    if (dz?.holdAt) {
      this._try('holdAt', () => dz.holdAt(h.item, pos, _q));
      return;
    }
    if (h.body) {
      if (!this._bodyOk(h.body)) {
        this.held = null;
        return;
      }
      this._try('holdBody', () => {
        if (h.body.isKinematic?.()) {
          h.body.setNextKinematicTranslation(pos);
          h.body.setNextKinematicRotation(_q);
        } else {
          h.body.setTranslation(pos, true);
          h.body.setRotation(_q, true);
          h.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
          h.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
        }
      });
    } else if (h.mesh) {
      h.mesh.position.copy(pos);
      h.mesh.quaternion.copy(_q);
    }
  }

  _release(vel) {
    const h = this.held;
    if (!h) return;
    this.held = null;
    this._try('release', () => this.game.destruction?.release?.(h.item, vel.clone()));
    if (h.body && this._bodyOk(h.body)) {
      this._try('releaseBody', () => {
        if (h.body.isDynamic?.()) {
          h.body.setLinvel(vel, true);
          h.body.setAngvel({ x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 4 }, true);
        }
      });
    }
    return h;
  }

  _drop() {
    this._release(this.hero.velocity.clone());
  }

  _throw() {
    const h = this.held;
    const from = this._heldPos(new THREE.Vector3());
    const dir = this._aimFrom(from, 250, new THREE.Vector3());
    const speed = Math.min(70, 70 * Math.sqrt(8000 / Math.max(h.mass, 100)));
    // nudge forward so it clears our capsule
    if (h.body && this._bodyOk(h.body)) this._try('nudge', () => !h.body.isKinematic?.() && h.body.setTranslation(_a.copy(from).addScaledVector(dir, 1.2), true));
    const vel = dir.clone().multiplyScalar(speed).add(this.hero.velocity);
    this._release(vel);
    if (h.body) this.thrown.push({ body: h.body, mass: h.mass, t: 0, last: vel.length() });
    this._pose('punchR', 0.3);
    this._sfx('whoosh', { volume: 1, pitch: 0.8 });
    this.game.fx.burst(from, { count: Math.ceil(16 * this.q), dir, speed: 20, spread: 0.5, color: 0xdfe9ff, life: 0.3, size: 0.4, gravity: 0 });
    this.game.fx.shake(0.25, 0.15);
  }

  _updateThrown(dt) {
    for (let i = this.thrown.length - 1; i >= 0; i--) {
      const t = this.thrown[i];
      t.t += dt;
      if (t.t > 6 || !this._bodyOk(t.body)) {
        this.thrown.splice(i, 1);
        continue;
      }
      const v = this._try('linvel', () => t.body.linvel());
      if (!v) {
        this.thrown.splice(i, 1);
        continue;
      }
      const s = Math.hypot(v.x, v.y, v.z);
      if (t.t > 0.06 && t.last > 15 && s < t.last * 0.55) {
        const p = t.body.translation();
        const pos = new THREE.Vector3(p.x, p.y, p.z);
        const power = Math.min((0.5 * t.mass * t.last * t.last) / 170, 20000);
        const radius = THREE.MathUtils.clamp(1.5 + Math.cbrt(t.mass) / 5, 2, 6);
        this._try('damage', () => this.game.damage(pos, radius, power, { kind: 'impact', fromHero: true, impulse: power, source: 'paragon-throw' }));
        this.game.fx.dust(pos, Math.min(radius, 3), Math.ceil(5 * this.q));
        this.game.fx.burst(pos, { count: Math.ceil(20 * this.q), speed: 10, color: 0xffd27a, life: 0.5 });
        const dist = pos.distanceTo(this.hero.position);
        this.game.fx.shake(Math.max(0, 0.8 - dist / 80), 0.3);
        this._sfx('smash', { position: pos, volume: 0.9 });
        this.thrown.splice(i, 1);
        continue;
      }
      t.last = s;
    }
  }

  // ---------------------------------------------------------------- flight feel
  _updateFlight(dt) {
    const g = this.game,
      fx = g.fx,
      hero = this.hero,
      input = g.input,
      rig = g.cameraRig,
      f = this.fl;
    const v = hero.velocity;
    const sp = v.length();
    f.cd -= dt;
    const boosting = hero.flying && input.down('sprint');

    if (hero.flying && input.pressed('sprint') && f.cd <= 0) {
      f.cd = 0.6;
      const c = hero.chest(_a);
      this._ringBurst(c, sp > 1 ? _b.copy(v).normalize() : hero.aimDir(_b), 14, 0.5);
      this._sfx('whoosh', { volume: 0.9, pitch: 0.7 });
      rig.fovKick = Math.max(rig.fovKick, 10);
    }

    if (sp > SONIC && !f.supersonic) {
      f.supersonic = true;
      this._sonicBoom();
    } else if (sp < SONIC * 0.85) f.supersonic = false;

    if (hero.flying && sp > 45 && !this.dive) {
      const back = _b.copy(v).multiplyScalar(-1 / sp);
      const c = hero.chest(_a);
      fx.burst(c, { count: Math.ceil((sp > 120 ? 3 : 1) * this.q), dir: back, speed: sp * 0.12, spread: 0.05, color: 0xfff4d6, life: 0.25, size: 0.28, gravity: 0 });
      if (sp > 90) {
        // speed lines: static motes ahead that we streak past
        const vd = _c.copy(v).multiplyScalar(1 / sp);
        const n = Math.ceil(3 * this.q);
        for (let i = 0; i < n; i++) {
          const p = _a
            .copy(rig.camera.position)
            .addScaledVector(vd, 25 + Math.random() * 45)
            .add({ x: (Math.random() - 0.5) * 16, y: (Math.random() - 0.5) * 10, z: (Math.random() - 0.5) * 16 });
          fx.burst(p, { count: 1, speed: 0.01, dir: vd, spread: 0, color: 0xffffff, life: 0.3, size: 0.22, gravity: 0 });
        }
      }
    }

    // supersonic wake: rattles the street below and the buildings we pass
    if (f.supersonic && hero.flying) {
      f.wakeT -= dt;
      if (f.wakeT <= 0) {
        f.wakeT = 0.15;
        const below = this._raycast(hero.position, _a.set(0, -1, 0), 30);
        if (below) {
          fx.dust(below.point, 3, Math.ceil(2 * this.q));
          this._try('damage', () => g.damage(below.point.clone(), 7, 250, { kind: 'impact', fromHero: true, impulse: 4000, noFx: true, source: 'paragon-wake' }));
        }
        this._try('damage', () => g.damage(hero.position.clone(), 6, 300, { kind: 'impact', fromHero: true, impulse: 2500, noFx: true, source: 'paragon-wake' }));
      }
    }

    // camera pulls back with speed
    const wantDist = this.savedDistance + (hero.flying ? Math.min(sp / 60, 3.5) : 0);
    rig.distance += (wantDist - rig.distance) * (1 - Math.exp(-dt * 3));
    if (boosting && sp > 60) rig.fovKick = Math.max(rig.fovKick, Math.min(sp / 10, 28));

    // wind loop
    if (hero.flying) {
      if (!f.wind) f.wind = this._loop('wind', { volume: 0 });
      f.wind?.setVolume?.(Math.min(sp / 200, 1) * 0.8);
      f.wind?.setPitch?.(0.6 + Math.min(sp / 250, 1));
    } else if (f.wind) f.wind = this._stopLoop(f.wind);
  }

  _ringBurst(center, axis, speed, size) {
    _c.set(Math.abs(axis.y) < 0.9 ? 0 : 1, Math.abs(axis.y) < 0.9 ? 1 : 0, 0);
    const u = new THREE.Vector3().crossVectors(axis, _c).normalize();
    const w = new THREE.Vector3().crossVectors(axis, u);
    const n = Math.ceil(28 * this.q);
    const dir = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      dir.copy(u).multiplyScalar(Math.cos(a)).addScaledVector(w, Math.sin(a));
      this.game.fx.burst(center, { count: 1, dir, speed, spread: 0.03, color: 0xffffff, life: 0.45, size, gravity: 0 });
    }
  }

  _sonicBoom() {
    const g = this.game,
      hero = this.hero;
    const vd = _b.copy(hero.velocity).normalize();
    const c = hero.chest(new THREE.Vector3()).addScaledVector(vd, 2);
    this._ringBurst(c, vd.clone(), 32, 1.0);
    g.fx.shockwave(c, 30, 0xffffff, 0.5);
    g.fx.flash(c, 0xffffff, 40, 30, 0.12);
    g.fx.shake(0.6, 0.35);
    g.cameraRig.fovKick = Math.max(g.cameraRig.fovKick, 25);
    this._sfx('sonic_boom', { position: c, volume: 1 });
    this._try('damage', () => g.damage(c, 10, 800, { kind: 'impact', fromHero: true, impulse: 6000, source: 'paragon-boom' }));
  }

  // ---------------------------------------------------------------- lifecycle hooks
  onLand(impact) {
    if (this.dive && this.dive.phase === 'dive') {
      this._meteorImpact(this.hero.position.clone());
      return;
    }
    if (impact > 22) {
      const g = this.game,
        p = this.hero.position.clone();
      const power = Math.min(impact * impact * 2, 20000);
      this._try('damage', () => g.damage(p, Math.min(2 + impact * 0.1, 12), power, { kind: 'impact', fromHero: true, impulse: power * 1.5, noFx: true, source: 'paragon-land' }));
      g.fx.shockwave(p, Math.min(impact * 0.5, 40), 0xe8dcc0, 0.5);
      g.fx.dust(p, Math.min(impact * 0.06, 4), Math.ceil(6 * this.q));
      this.decals.add(_a.copy(p).setY(p.y + 0.02), UP, 'crater', Math.min(1 + impact * 0.05, 6));
      this._sfx('land_heavy', { position: p, volume: Math.min(impact / 60, 1) });
      if (impact > 50) this.hitStop.trigger(0.06, 0.08);
    }
  }

  onDamaged(amount, source = {}) {
    // bullets and small debris bounce off
    if (amount < 40) {
      if (Math.random() < 0.3) this.game.fx.burst(this.hero.chest(_a), { count: 3, speed: 6, color: 0xffe9a0, life: 0.2, size: 0.15 });
      return 0;
    }
    if (source?.source?.startsWith?.('paragon')) return 0;
    return amount;
  }

  update(dt) {
    const hero = this.hero,
      input = this.game.input;
    this.hitStop.update(dt);
    this.decals.update(dt);
    this._updatePending();
    this._updateRings(dt);

    if (this.invulnTimer > 0) {
      this.invulnTimer -= dt;
      if (this.invulnTimer <= 0) hero.invulnerable = this.savedInvuln;
    }

    // safety: never leave holds running if the hero missed a release
    if (this.heat.active && !input.down('a2')) this._heatStop();
    if (this.frost.active && !input.down('a3')) this._frostStop();
    if (this.dive && !this._ownsMove()) {
      this.dive = null;
      this.invulnTimer = 0.01;
    }
    if (this.stomp && !this._ownsMove()) this.stomp = null;
    if (this.pending && !this._ownsMove()) this.pending = null;

    if (input.pressed('interact')) {
      if (this.held) this._drop();
      else if (!this.dive && !this.stomp) this._grab();
    }
    if (this.held) this._updateHeld(dt);
    this._updateThrown(dt);
    this._updateFlight(dt);

    if (this.model) {
      const want = this.heat.active && !this.heat.starved ? 1 : this.dive ? 0.7 : 0;
      this.model.eyeGlow += (want - this.model.eyeGlow) * (1 - Math.exp(-dt * (want > this.model.eyeGlow ? 14 : 4)));
      if (this.poseTimer > 0) {
        this.poseTimer -= dt;
        this.model.pose = this.poseName;
      }
    }
  }

  dispose() {
    const hero = this.hero,
      g = this.game;
    this.hitStop.dispose();
    this._heatStop();
    this._frostStop();
    this.fl.wind = this._stopLoop(this.fl.wind);
    if (this.held) this._try('dispose-release', () => this._drop());
    this._clearMove();
    this.dive = this.stomp = this.pending = null;
    if (this.invulnTimer > 0 || hero.invulnerable) hero.invulnerable = this.savedInvuln;
    if (g.cameraRig) g.cameraRig.distance = this.savedDistance;
    for (const b of this.beams) b.dispose();
    g.scene.remove(this.hitGlow);
    this.hitGlow.geometry.dispose();
    this.hitGlow.material.dispose();
    this.decals.dispose();
    this.model?.dispose?.();
    this.thrown.length = 0;
    this.rings.length = 0;
  }
}

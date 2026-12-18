import * as THREE from 'three';

/**
 * Thrust-based flight for the Vanguard suit (installed as hero.moveOverride while flying).
 *
 *  - Thrust vector = stick (camera-aim forward + strafe) + jump/descend for vertical.
 *  - Stabilisers cancel gravity; the rest is momentum: quadratic + small linear drag, no target-speed lerp.
 *  - Cruise: 34 m/s² thrust → ~48 m/s terminal.  Boost (sprint): 95 m/s² + streamlined drag → ~160 m/s terminal.
 *  - Stick idle → hover mode: thrusters counter-fire to brake (exp. decay) and hold altitude.
 *  - Vectoring assist bleeds sideways velocity so turns carve instead of skating.
 *  - Collision detection from lost displacement: momentum is killed and a high-speed ram damages what was hit.
 */
const CRUISE_ACCEL = 34;
const CRUISE_TOP = 48;
const BOOST_ACCEL = 95;
const BOOST_TOP = 160;
const LAUNCH_TIME = 0.45;

const _aim = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _wish = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _actual = new THREE.Vector3();
const _lost = new THREE.Vector3();
const _tmp = new THREE.Vector3();

export class Flight {
  constructor(vg) {
    this.vg = vg;
    this.game = vg.game;
    this.hero = vg.hero;
    this.engaged = false;
    this.thrust = 0; // 0..~1.6 visual/audio thrust level
    this.boosting = false;
    this.brake = 0; // external hover lock (beam/shield) 0..1
    this.launchT = 0;
    this.lastPos = new THREE.Vector3();
    this.lastVel = new THREE.Vector3();
    this.lastDt = 0;
    this.hasLast = false;
    this.pitch = 0;
    this.roll = 0;
    this.ramCooldown = 0;
    this.step = this.step.bind(this);
    this.baseDistance = this.game.cameraRig.distance;
  }

  engage() {
    const h = this.hero;
    this.engaged = true;
    this.hasLast = false;
    h.moveOverride = this.step;
    if (h.grounded || h.airTime < 0.3) {
      this.launchT = LAUNCH_TIME;
      h.velocity.y = Math.max(h.velocity.y, 8);
      const g = this.game;
      g.fx.burst(h.position, { count: 24, color: 0x9fdcff, speed: 9, life: 0.5, size: 0.5, gravity: 2 });
      g.fx.dust(h.position, 3, 5);
      g.fx.shockwave(h.position, 5, 0x8fe8ff, 0.4);
      g.audio.play('whoosh', { position: h.position, volume: 0.8, pitch: 0.8 });
    }
  }

  disengage() {
    this.engaged = false;
    if (this.hero.moveOverride === this.step) this.hero.moveOverride = null;
    this.boosting = false;
  }

  /** moveOverride: must set hero.velocity. */
  step(dt) {
    const g = this.game;
    const h = this.hero;
    const input = g.input;
    const v = h.velocity;
    if (dt <= 0) return;

    // ---- collision response: compare last frame's intended vs actual displacement ----
    this.ramCooldown = Math.max(0, this.ramCooldown - dt);
    if (this.hasLast && this.lastDt > 0) {
      _actual.copy(h.position).sub(this.lastPos).divideScalar(this.lastDt);
      _lost.copy(this.lastVel).sub(_actual);
      const lost = _lost.length();
      if (lost > 4 && this.lastVel.lengthSq() > 36) {
        v.sub(_lost); // momentum absorbed by the obstacle
        if (lost > 28 && this.ramCooldown <= 0) this._ram(lost, _tmp.copy(_lost).normalize());
      }
    }

    // ---- thrust command ----
    h.forward(_fwd);
    _right.set(-_fwd.z, 0, _fwd.x);
    h.aimDir(_aim);
    _wish.set(0, 0, 0).addScaledVector(_aim, input.move.y).addScaledVector(_right, input.move.x);
    _wish.y += input.vertical;
    let m = Math.min(_wish.length(), 1);
    if (m > 1e-3) _wish.normalize();
    m *= 1 - this.brake;
    const boost = input.down('sprint') && m > 0.2;
    if (boost && !this.boosting) {
      g.audio.play('whoosh', { position: h.position, volume: 1, pitch: 0.6 });
      g.fx.shockwave(h.position.clone().setY(h.position.y + 1), 3, 0x9fe8ff, 0.3);
    }
    this.boosting = boost;
    const accel = boost ? BOOST_ACCEL : CRUISE_ACCEL;
    const top = boost ? BOOST_TOP : CRUISE_TOP;
    const dragC = accel / (top * top);

    _acc.copy(_wish).multiplyScalar(accel * m);
    // gravity is fully cancelled by stabilisers (lift == m*g), so it nets out of _acc
    const speed = v.length();
    if (m < 0.1) {
      // hover: counter-thrust brake, gentle bob
      _acc.addScaledVector(v, -2.4);
      _acc.y += Math.sin(g.time * 2.2) * 0.35;
    } else if (speed > 1) {
      // vectoring assist: bleed velocity perpendicular to the thrust direction
      const along = v.dot(_wish);
      _tmp.copy(v).addScaledVector(_wish, -along);
      _acc.addScaledVector(_tmp, -(boost ? 1.1 : 1.8));
    }
    // aerodynamic drag (quadratic) + small linear
    _acc.addScaledVector(v, -(dragC * speed + 0.12));
    if (this.launchT > 0) {
      this.launchT -= dt;
      _acc.y += 22;
    }
    v.addScaledVector(_acc, dt);
    if (this.brake > 0) v.multiplyScalar(Math.exp(-dt * 5 * this.brake));

    // ---- visual state ----
    const targetThrust = 0.35 + m * 0.6 + (boost ? 0.65 : 0) + (this.launchT > 0 ? 0.6 : 0);
    this.thrust += (targetThrust - this.thrust) * (1 - Math.exp(-dt * 8));
    const hs = Math.hypot(v.x, v.z);
    const sp = v.length();
    const pitchT = sp > 3 ? Math.min(Math.atan2(hs, Math.max(v.y, -hs * 0.3) + 6), 1.45) * Math.min(sp / 25, 1) : 0.08;
    this.pitch += (pitchT - this.pitch) * (1 - Math.exp(-dt * 5));
    this.roll += (-input.move.x * 0.55 * Math.min(sp / 20, 1) - this.roll) * (1 - Math.exp(-dt * 4));

    // camera feel
    const rig = g.cameraRig;
    if (sp > 35) rig.fovKick = Math.max(rig.fovKick, Math.min((sp - 35) / 6, 22));
    // CameraRig follows with a ~1/20 s lag (≈ v/20 m behind); shorten the boom to keep the suit framed
    const wantDist = Math.max(2.5, this.baseDistance + Math.min(sp / 160, 1) * 2 - sp / 20);
    rig.distance += (wantDist - rig.distance) * (1 - Math.exp(-dt * 3));

    this.lastPos.copy(h.position);
    this.lastVel.copy(v);
    this.lastDt = dt;
    this.hasLast = true;
  }

  _ram(lostSpeed, dir) {
    const g = this.game;
    const h = this.hero;
    const at = h.chest(_tmp).addScaledVector(dir, 1.2);
    const power = Math.min((0.5 * (h.stats.mass ?? 350) * lostSpeed * lostSpeed) / 1000, 9000);
    g.damage(at.clone(), Math.min(2.5 + lostSpeed * 0.04, 8), power, { kind: 'impact', fromHero: true, direction: dir.clone(), source: 'hero' });
    g.fx.burst(at, { count: 30, color: 0xffcc88, speed: 14, life: 0.6, size: 0.5 });
    g.fx.dust(at, 4, 6);
    g.fx.shake(Math.min(lostSpeed / 60, 1.5), 0.35);
    g.audio.play('smash', { position: at, volume: 1 });
    // armour takes a little of it
    h.takeDamage?.(lostSpeed * 1.5, { kind: 'impact', self: true });
    if (lostSpeed > 60) g.hitStop?.(0.08, 0.05);
    this.ramCooldown = 0.25;
  }

  dispose() {
    this.disengage();
    this.game.cameraRig.distance = this.baseDistance;
  }
}

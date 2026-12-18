import * as THREE from 'three';
import { G } from './Physics.js';

/**
 * Third-person orbit camera that follows game.hero.
 *   rig.yaw / rig.pitch      radians; hero movement is relative to yaw
 *   rig.distance             desired boom length (powers may change it, e.g. zoom out when flying fast)
 *   rig.fovKick              extra FOV in degrees added on top of base (speed effect); decays automatically
 *   rig.aimDirection(out)    world-space direction the crosshair points at
 *   rig.aimPoint(maxDist)    raycast from camera through crosshair -> world point (for beams, punches, throws)
 *   rig.target               smoothed follow point (read-only)
 *   rig.lookAhead / rig.speedFov / rig.followStiffness / rig.verticalStiffness   feel tuning
 *
 * Feel:
 *   - critically damped follow with velocity feed-forward (measured from hero movement, so no lag at
 *     constant speed and no drift when blocked or paused); vertical is softer than horizontal so steps and
 *     small hops don't jerk the view
 *   - look-ahead in the movement direction (more at speed)
 *   - automatic FOV widening at high speed (speedster, flight) on top of rig.fovKick
 *   - boom pushed in against static geometry (physics raycast toward the real camera spot), eased back out
 *   - landing dip, smooth multi-sine shake driven by fx.shakeAmt / fx.shakeTime
 */
const _off = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _want = new THREE.Vector3();
const _cast = new THREE.Vector3();
const _la = new THREE.Vector3();
const _mv = new THREE.Vector3();
const _r = [0, 0];
const AXES = ['x', 'y', 'z'];

/** Exact critically damped step of value x / velocity v toward a target moving at tv. Stable for any dt. */
function critStep(x, v, target, tv, omega, dt, out) {
  const e = x - target;
  const ev = v - tv;
  const ex = Math.exp(-omega * dt);
  const temp = (ev + omega * e) * dt;
  out[0] = target + (e + temp) * ex;
  out[1] = tv + (ev - omega * temp) * ex;
}

export class CameraRig {
  constructor(game) {
    this.game = game;
    this.camera = game.camera;
    this.yaw = 0;
    this.pitch = -0.15;
    this.distance = 7;
    this.currentDistance = 7;
    this.height = 1.6;
    this.baseFov = 65;
    this.fovKick = 0;
    this.sensitivity = 0.0035;
    this.touchSensitivity = 0.006;
    this.target = new THREE.Vector3();

    this.followStiffness = 16; // horizontal spring (1/s); higher = tighter
    this.verticalStiffness = 9; // vertical spring when grounded (softer)
    this.lookAhead = 1; // multiplier on movement look-ahead (0 disables)
    this.speedFov = 1; // multiplier on automatic high-speed FOV widening (0 disables)

    this._vel = new THREE.Vector3(); // spring velocity of target
    this._ahead = new THREE.Vector3(); // damped look-ahead offset
    this._aheadVel = new THREE.Vector3();
    this._heroVel = new THREE.Vector3(); // measured hero velocity (smoothed)
    this._prevHeroPos = new THREE.Vector3();
    this._snap = true;
    this._hero = null;
    this._shakeT = Math.random() * 100;
    this._autoFov = 0;

    const ev = game.events;
    ev?.on?.('hero:spawned', () => {
      this._snap = true;
    });
    ev?.on?.('hero:land', ({ speed } = {}) => {
      // landing dip: kick the vertical spring down, proportional to impact
      if (!(speed > 4)) return;
      const s = this.game.hero?.scale ?? 1;
      this._vel.y -= Math.min(speed * 0.12, 7) * Math.sqrt(s);
    });
  }

  update(dt) {
    const input = this.game.input;
    const sens = input.isTouch ? this.touchSensitivity : this.sensitivity;
    this.yaw -= input.look.x * sens;
    this.pitch -= input.look.y * sens;
    this.pitch = THREE.MathUtils.clamp(this.pitch, -1.35, 1.2);

    const hero = this.game.hero;
    if (!hero) {
      // attract mode: slow orbit over the city
      this.yaw += dt * 0.05;
      this.camera.position.set(Math.sin(this.yaw) * 220, 120, Math.cos(this.yaw) * 220);
      this.camera.lookAt(0, 20, 0);
      this._snap = true;
      return;
    }
    if (hero !== this._hero) {
      this._hero = hero;
      this._snap = true;
    }
    const scale = hero.scale ?? 1;

    // measured velocity: zero when paused, blocked by a wall or in hit-stop (hero.velocity may not be)
    const hv = this._heroVel;
    if (dt > 0 && !this._snap) {
      _mv.copy(hero.position).sub(this._prevHeroPos).divideScalar(dt);
      if (_mv.lengthSq() > 300 * 300) _mv.setLength(300);
      hv.lerp(_mv, 1 - Math.exp(-dt * 25));
    } else hv.set(0, 0, 0);
    this._prevHeroPos.copy(hero.position);

    _tgt.copy(hero.position);
    _tgt.y += this.height * scale;

    // ---- look-ahead (movement direction, grows with speed, damped so turns ease in)
    const hspeed = Math.hypot(hv.x, hv.z);
    // full look-ahead when running away from the camera, less sideways, little when running toward it
    const fwdDot = hspeed > 0.5 ? (-Math.sin(this.yaw) * hv.x - Math.cos(this.yaw) * hv.z) / hspeed : 0;
    const laLen = this.lookAhead * Math.min(hspeed * 0.035, 2.6) * Math.sqrt(scale) * THREE.MathUtils.clamp(0.55 + 0.45 * fwdDot, 0.2, 1);
    if (hspeed > 0.5) _la.set((hv.x / hspeed) * laLen, 0, (hv.z / hspeed) * laLen);
    else _la.set(0, 0, 0);
    if (hero.flying) _la.y = THREE.MathUtils.clamp(hv.y * 0.02, -1, 1) * this.lookAhead;

    const far = this.target.distanceToSquared(_tgt) > 40 * 40 * scale * scale;
    if (this._snap || far || !(dt > 0)) {
      this.target.copy(_tgt);
      this._vel.set(0, 0, 0);
      this._ahead.set(0, 0, 0);
      this._aheadVel.set(0, 0, 0);
      this._snap = false;
    } else {
      for (const k of AXES) {
        critStep(this._ahead[k], this._aheadVel[k], _la[k], 0, 3.5, dt, _r);
        this._ahead[k] = _r[0];
        this._aheadVel[k] = _r[1];
      }
      _tgt.add(this._ahead);
      // ---- critically damped follow with velocity feed-forward
      const wH = this.followStiffness;
      const wV = hero.flying ? wH : hero.grounded ? this.verticalStiffness : this.verticalStiffness * 1.4;
      critStep(this.target.x, this._vel.x, _tgt.x, hv.x, wH, dt, _r);
      this.target.x = _r[0];
      this._vel.x = _r[1];
      critStep(this.target.z, this._vel.z, _tgt.z, hv.z, wH, dt, _r);
      this.target.z = _r[0];
      this._vel.z = _r[1];
      critStep(this.target.y, this._vel.y, _tgt.y, hero.grounded ? 0 : hv.y, wV, dt, _r);
      this.target.y = _r[0];
      this._vel.y = _r[1];
      // never lose the hero: clamp lag
      const maxH = 2.5 * scale + hspeed * 0.03;
      const dx = this.target.x - _tgt.x;
      const dz = this.target.z - _tgt.z;
      const dh = Math.hypot(dx, dz);
      if (dh > maxH) {
        this.target.x = _tgt.x + (dx / dh) * maxH;
        this.target.z = _tgt.z + (dz / dh) * maxH;
      }
      const maxV = 1.6 * scale;
      if (this.target.y > _tgt.y + maxV) this.target.y = _tgt.y + maxV;
      else if (this.target.y < _tgt.y - maxV) this.target.y = _tgt.y - maxV;
    }

    // ---- boom with collision push-in
    _off.set(Math.sin(this.yaw) * Math.cos(this.pitch), -Math.sin(this.pitch), Math.cos(this.yaw) * Math.cos(this.pitch));
    _dir.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw)); // shoulder (right) axis
    const want = this.distance * scale;
    const shoulder = 0.6 * scale;
    // cast toward the real (shouldered) camera spot so the offset can't poke through walls
    _want.copy(_off).multiplyScalar(want).addScaledVector(_dir, shoulder);
    const castLen = _want.length() || 1;
    _cast.copy(_want).divideScalar(castLen);
    let allowed = want;
    const phys = this.game.physics;
    if (phys?.raycast) {
      const hit = phys.raycast(this.target, _cast, castLen + 0.5, G.STATIC);
      if (hit) allowed = Math.max(((hit.distance - 0.5) / castLen) * want, 1.2);
    }
    // pull in fast (no clipping), ease back out slowly
    const k = allowed < this.currentDistance ? 30 : 4;
    this.currentDistance += (allowed - this.currentDistance) * (1 - Math.exp(-dt * k));
    const f = want > 0 ? Math.min(1, this.currentDistance / want + 0.3) : 1;
    const cam = this.camera;
    cam.position.copy(this.target).addScaledVector(_off, this.currentDistance).addScaledVector(_dir, shoulder * f);
    if (cam.position.y < 0.3) cam.position.y = 0.3;
    cam.lookAt(this.target.x + _dir.x * shoulder, this.target.y, this.target.z + _dir.z * shoulder);

    // ---- shake: smooth multi-sine noise (reads fx.shakeAmt / shakeTime set by fx.shake)
    const fx = this.game.fx;
    if (fx && fx.shakeAmt > 0) {
      const a = fx.shakeAmt * Math.min(fx.shakeTime * 3, 1);
      const t = (this._shakeT += dt * 38);
      cam.position.x += (Math.sin(t) + Math.sin(t * 2.31 + 1.3) * 0.5) * a * 0.33;
      cam.position.y += (Math.sin(t * 1.17 + 2.1) + Math.sin(t * 2.73 + 0.4) * 0.5) * a * 0.33;
      cam.position.z += (Math.sin(t * 0.93 + 4.2) + Math.sin(t * 2.05 + 2.9) * 0.5) * a * 0.33;
      cam.rotateZ(Math.sin(t * 0.77 + 0.6) * Math.min(a, 2) * 0.012); // a touch of roll sells big hits
    }

    // ---- FOV: power kicks + automatic speed widening (speedster, flight)
    const speed = hv.length() / Math.sqrt(scale);
    const auto = this.speedFov * THREE.MathUtils.clamp((speed - 14) / 70, 0, 1) * (hero.flying ? 14 : 12);
    this._autoFov += (auto - this._autoFov) * (1 - Math.exp(-dt * 3));
    const fov = this.baseFov + Math.min(this.fovKick + this._autoFov, 32);
    if (Math.abs(cam.fov - fov) > 0.05) {
      cam.fov += (fov - cam.fov) * (1 - Math.exp(-dt * 6));
      cam.updateProjectionMatrix();
    }
    this.fovKick *= Math.exp(-dt * 2);
  }

  aimDirection(out = new THREE.Vector3()) {
    return this.camera.getWorldDirection(out);
  }

  /** World point under crosshair (or far point). */
  aimPoint(maxDist = 300, out = new THREE.Vector3()) {
    const o = this.camera.position;
    const d = this.aimDirection(new THREE.Vector3());
    const hit = this.game.physics.raycast(o, d, maxDist, ~(G.HERO | G.SENSOR) & 0xffff, this.game.hero?.body);
    if (hit) return out.copy(hit.point);
    return out.copy(o).addScaledVector(d, maxDist);
  }
}

import * as THREE from 'three';
import { G } from './Physics.js';

/**
 * Third-person orbit camera that follows game.hero.
 *   rig.yaw / rig.pitch      radians; hero movement is relative to yaw
 *   rig.distance             desired boom length (powers may change it, e.g. zoom out when flying fast)
 *   rig.fovKick              extra FOV in degrees added on top of base (speed effect); decays automatically
 *   rig.aimDirection(out)    world-space direction the crosshair points at
 *   rig.aimPoint(maxDist)    raycast from camera through crosshair -> world point (for beams, punches, throws)
 */
const _off = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _dir = new THREE.Vector3();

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
    this.invertY = false;
    this.target = new THREE.Vector3();
  }

  update(dt) {
    const input = this.game.input;
    const sens = input.isTouch ? this.touchSensitivity : this.sensitivity;
    this.yaw -= input.look.x * sens;
    this.pitch -= input.look.y * sens * (this.invertY ? -1 : 1);
    this.pitch = THREE.MathUtils.clamp(this.pitch, -1.35, 1.2);

    const hero = this.game.hero;
    if (!hero) {
      // attract mode: slow orbit over the city
      this.yaw += dt * 0.05;
      this.camera.position.set(Math.sin(this.yaw) * 220, 120, Math.cos(this.yaw) * 220);
      this.camera.lookAt(0, 20, 0);
      return;
    }
    const scale = hero.scale ?? 1;
    _tgt.copy(hero.position);
    _tgt.y += this.height * scale;
    this.target.lerp(_tgt, 1 - Math.exp(-dt * 20));

    _off.set(Math.sin(this.yaw) * Math.cos(this.pitch), -Math.sin(this.pitch), Math.cos(this.yaw) * Math.cos(this.pitch));
    const want = this.distance * scale;
    // keep camera out of walls
    const hit = this.game.physics.raycast(this.target, _off, want + 0.5, G.STATIC);
    const allowed = hit ? Math.max(hit.distance - 0.5, 1.2) : want;
    this.currentDistance += (allowed - this.currentDistance) * (1 - Math.exp(-dt * (allowed < this.currentDistance ? 30 : 5)));
    this.camera.position.copy(this.target).addScaledVector(_off, this.currentDistance);
    // shoulder offset
    _dir.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    this.camera.position.addScaledVector(_dir, 0.6 * scale);
    if (this.camera.position.y < 0.3) this.camera.position.y = 0.3;
    this.camera.lookAt(this.target.x + _dir.x * 0.6 * scale, this.target.y, this.target.z + _dir.z * 0.6 * scale);

    const fx = this.game.fx;
    if (fx.shakeAmt > 0) {
      const a = fx.shakeAmt * Math.min(fx.shakeTime * 3, 1);
      this.camera.position.x += (Math.random() - 0.5) * a;
      this.camera.position.y += (Math.random() - 0.5) * a;
      this.camera.position.z += (Math.random() - 0.5) * a;
    }
    const fov = this.baseFov + this.fovKick;
    if (Math.abs(this.camera.fov - fov) > 0.05) {
      this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-dt * 6));
      this.camera.updateProjectionMatrix();
    }
    this.fovKick *= Math.exp(-dt * 2);
  }

  aimDirection(out = new THREE.Vector3()) {
    return this.camera.getWorldDirection(out);
  }

  /** World point under crosshair (or far point). */
  aimPoint(maxDist = 300, out = new THREE.Vector3()) {
    const o = this.camera.position;
    const d = this.aimDirection(_dir.clone());
    const hit = this.game.physics.raycast(o, d, maxDist, ~(G.HERO | G.SENSOR) & 0xffff, this.game.hero?.body);
    if (hit) return out.copy(hit.point);
    return out.copy(o).addScaledVector(d, maxDist);
  }
}

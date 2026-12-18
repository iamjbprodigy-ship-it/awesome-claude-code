import * as THREE from 'three';

/**
 * Procedural low-poly humanoid (~1.8m tall, feet at y=0 of the group).
 * Power sets can pass a palette and add accessories to `model.parts.*` (cape, armor plates, glow, etc).
 *
 *   const model = new HeroModel({ suit, accent, skin, emissive })
 *   model.group               -> add to scene
 *   model.parts               -> { hips, torso, chest, head, armL, armR, foreL, foreR, legL, legR, shinL, shinR }
 *   model.animate(dt, state)  -> state: { speed, grounded, flying, flySpeed, verticalSpeed, pose? }
 *   model.pose = 'fly'|'punch'|'smash'|'charge'|null   (override pose for one frame; powers set it)
 */
export class HeroModel {
  constructor(palette = {}) {
    const suit = new THREE.MeshStandardMaterial({ color: palette.suit ?? 0x2244aa, roughness: 0.5, metalness: palette.metal ?? 0.1 });
    const accent = new THREE.MeshStandardMaterial({ color: palette.accent ?? 0xcc2222, roughness: 0.45, metalness: palette.metal ?? 0.1 });
    const skin = new THREE.MeshStandardMaterial({ color: palette.skin ?? 0xd8a27c, roughness: 0.8 });
    this.materials = { suit, accent, skin };
    if (palette.emissive) {
      this.materials.glow = new THREE.MeshStandardMaterial({ color: palette.emissive, emissive: palette.emissive, emissiveIntensity: 2 });
    }

    const g = new THREE.Group();
    const part = (geo, mat, parent, x, y, z) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.castShadow = true;
      parent.add(m);
      return m;
    };
    const pivot = (parent, x, y, z) => {
      const o = new THREE.Object3D();
      o.position.set(x, y, z);
      parent.add(o);
      return o;
    };

    const hips = pivot(g, 0, 0.95, 0);
    const torso = pivot(hips, 0, 0.05, 0);
    const chest = part(new THREE.BoxGeometry(0.5, 0.6, 0.28), suit, torso, 0, 0.32, 0);
    part(new THREE.BoxGeometry(0.42, 0.18, 0.26), accent, torso, 0, 0.02, 0); // belt
    const neck = pivot(torso, 0, 0.68, 0);
    const head = part(new THREE.SphereGeometry(0.14, 12, 10), skin, neck, 0, 0.12, 0);
    head.scale.set(1, 1.15, 1.05);
    const hair = part(new THREE.SphereGeometry(0.145, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55), palette.hair ? new THREE.MeshStandardMaterial({ color: palette.hair }) : suit, neck, 0, 0.14, -0.01);
    hair.scale.set(1.02, 1.1, 1.08);

    const limb = (len, r) => new THREE.CapsuleGeometry(r, len, 4, 8).translate(0, -len / 2 - r, 0);
    const armL = pivot(torso, -0.33, 0.58, 0);
    const armR = pivot(torso, 0.33, 0.58, 0);
    part(limb(0.22, 0.07), suit, armL, 0, 0, 0);
    part(limb(0.22, 0.07), suit, armR, 0, 0, 0);
    const foreL = pivot(armL, 0, -0.34, 0);
    const foreR = pivot(armR, 0, -0.34, 0);
    part(limb(0.2, 0.06), accent, foreL, 0, 0, 0);
    part(limb(0.2, 0.06), accent, foreR, 0, 0, 0);
    const legL = pivot(hips, -0.13, -0.02, 0);
    const legR = pivot(hips, 0.13, -0.02, 0);
    part(limb(0.3, 0.09), suit, legL, 0, 0, 0);
    part(limb(0.3, 0.09), suit, legR, 0, 0, 0);
    const shinL = pivot(legL, 0, -0.45, 0);
    const shinR = pivot(legR, 0, -0.45, 0);
    part(limb(0.3, 0.075), accent, shinL, 0, 0, 0);
    part(limb(0.3, 0.075), accent, shinR, 0, 0, 0);

    this.group = g;
    this.parts = { hips, torso, chest, neck, head, armL, armR, foreL, foreR, legL, legR, shinL, shinR };
    this.phase = 0;
    this.pose = null;
  }

  animate(dt, s) {
    const p = this.parts;
    const lerp = (o, prop, v, k = 12) => {
      o.rotation[prop] += (v - o.rotation[prop]) * (1 - Math.exp(-dt * k));
    };
    if (s.flying || this.pose === 'fly') {
      const fast = Math.min((s.flySpeed ?? 0) / 30, 1);
      lerp(p.hips, 'x', fast * 1.35);
      lerp(p.armR, 'x', -fast * 2.9);
      lerp(p.armL, 'x', fast * 0.2);
      lerp(p.armL, 'z', -0.2);
      lerp(p.armR, 'z', 0);
      lerp(p.legL, 'x', 0.05);
      lerp(p.legR, 'x', -0.05 + Math.sin(this.phase * 2) * 0.03);
      lerp(p.shinL, 'x', 0.15);
      lerp(p.shinR, 'x', 0.3);
      lerp(p.neck, 'x', -fast * 1.1);
      this.phase += dt;
    } else if (!s.grounded) {
      lerp(p.hips, 'x', 0);
      lerp(p.neck, 'x', 0);
      lerp(p.armL, 'x', -0.6);
      lerp(p.armR, 'x', -0.6);
      lerp(p.armL, 'z', -0.5);
      lerp(p.armR, 'z', 0.5);
      lerp(p.legL, 'x', -0.6);
      lerp(p.legR, 'x', 0.2);
      lerp(p.shinL, 'x', 0.9);
      lerp(p.shinR, 'x', 0.4);
    } else {
      const sp = s.speed ?? 0;
      const k = Math.min(sp / 6, 1.4);
      this.phase += dt * (2 + sp * 1.4);
      const sw = Math.sin(this.phase) * 0.9 * k;
      lerp(p.hips, 'x', Math.min(sp / 40, 0.5), 20);
      lerp(p.neck, 'x', -Math.min(sp / 40, 0.4), 20);
      lerp(p.legL, 'x', sw, 30);
      lerp(p.legR, 'x', -sw, 30);
      lerp(p.shinL, 'x', Math.max(0, -Math.cos(this.phase)) * 1.2 * k, 30);
      lerp(p.shinR, 'x', Math.max(0, Math.cos(this.phase)) * 1.2 * k, 30);
      lerp(p.armL, 'x', -sw * 0.8, 30);
      lerp(p.armR, 'x', sw * 0.8, 30);
      lerp(p.armL, 'z', -0.08);
      lerp(p.armR, 'z', 0.08);
      lerp(p.foreL, 'x', -0.3 - k * 0.6);
      lerp(p.foreR, 'x', -0.3 - k * 0.6);
    }
    if (this.pose === 'punch') {
      p.armR.rotation.x = -1.6;
      p.foreR.rotation.x = 0;
    } else if (this.pose === 'smash') {
      p.armL.rotation.x = p.armR.rotation.x = -2.8;
      p.foreL.rotation.x = p.foreR.rotation.x = -0.4;
    } else if (this.pose === 'charge') {
      p.armL.rotation.x = p.armR.rotation.x = -1.4;
      p.armL.rotation.z = -0.3;
      p.armR.rotation.z = 0.3;
    }
    this.pose = null;
  }
}

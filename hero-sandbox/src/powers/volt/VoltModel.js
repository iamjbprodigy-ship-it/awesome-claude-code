import * as THREE from 'three';
import { HeroModel } from '../../player/HeroModel.js';

/**
 * Volt's look (original design): charcoal pressure-suit, full cowl with a wrap-around electric-cyan visor,
 * swept-back fins at the temples, glowing energy seams down arms/legs and a chevron "V" on the chest.
 *
 * animate() runs the base gait, then Volt.postAnimate() overrides it for sprint lean / wall-run / punches.
 */
export const VOLT_ENERGY = 0x33e6ff;
export const VOLT_HOT = 0xb8f6ff;

export class VoltModel extends HeroModel {
  constructor() {
    super({ suit: 0x2f343c, accent: 0x3d434d, skin: 0xc99a78, emissive: VOLT_ENERGY, hair: 0x2f343c, metal: 0.35 });
    const p = this.parts;
    const glow = this.materials.glow;
    glow.emissiveIntensity = 2.2;
    this.group.rotation.order = 'YXZ';
    const suit = this.materials.suit;
    const add = (geo, mat, parent, x, y, z, rx = 0, ry = 0, rz = 0) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.set(rx, ry, rz);
      m.castShadow = mat !== glow;
      parent.add(m);
      return m;
    };

    // full cowl: head becomes suit-coloured, chin keeps a sliver of skin
    p.head.material = suit;
    add(new THREE.SphereGeometry(0.1, 10, 6, 0, Math.PI * 2, Math.PI * 0.55, Math.PI * 0.45), this.materials.skin, p.neck, 0, 0.1, 0.035);
    // wrap-around visor
    const visor = add(new THREE.TorusGeometry(0.15, 0.028, 6, 20, Math.PI * 1.1), glow, p.neck, 0, 0.16, 0, Math.PI / 2, 0, Math.PI * 0.95);
    visor.scale.set(1, 1.05, 0.6);
    // temple fins
    const finGeo = new THREE.ConeGeometry(0.035, 0.22, 4).rotateX(-Math.PI / 2 - 0.5);
    add(finGeo, glow, p.neck, -0.15, 0.2, -0.06, 0, -0.25, 0);
    add(finGeo, glow, p.neck, 0.15, 0.2, -0.06, 0, 0.25, 0);

    // chest chevron (V) + seams
    const bar = new THREE.BoxGeometry(0.035, 0.3, 0.02);
    add(bar, glow, p.torso, -0.08, 0.38, 0.145, 0, 0, 0.55);
    add(bar, glow, p.torso, 0.08, 0.38, 0.145, 0, 0, -0.55);
    add(new THREE.BoxGeometry(0.44, 0.02, 0.27), glow, p.torso, 0, 0.12, 0); // belt line
    add(new THREE.BoxGeometry(0.02, 0.5, 0.02), glow, p.torso, -0.26, 0.33, 0.05);
    add(new THREE.BoxGeometry(0.02, 0.5, 0.02), glow, p.torso, 0.26, 0.33, 0.05);
    // shoulder plates
    const plate = new THREE.SphereGeometry(0.1, 8, 6, 0, Math.PI * 2, 0, Math.PI / 2);
    add(plate, this.materials.accent, p.armL, 0, 0.02, 0).scale.set(1, 0.6, 1);
    add(plate, this.materials.accent, p.armR, 0, 0.02, 0).scale.set(1, 0.6, 1);
    // limb seams
    const seam = (len) => new THREE.BoxGeometry(0.018, len, 0.018).translate(0, -len / 2, 0);
    for (const [part, len, x] of [
      [p.armL, 0.34, -0.06],
      [p.armR, 0.34, 0.06],
      [p.foreL, 0.32, -0.055],
      [p.foreR, 0.32, 0.055],
      [p.legL, 0.46, -0.085],
      [p.legR, 0.46, 0.085],
      [p.shinL, 0.42, -0.07],
      [p.shinR, 0.42, 0.07],
    ]) add(seam(len), glow, part, x, -0.02, 0.02);
    // boots with glowing soles
    const boot = new THREE.BoxGeometry(0.15, 0.08, 0.26);
    add(boot, this.materials.accent, p.shinL, 0, -0.47, 0.04);
    add(boot, this.materials.accent, p.shinR, 0, -0.47, 0.04);
    add(new THREE.BoxGeometry(0.15, 0.015, 0.26), glow, p.shinL, 0, -0.515, 0.04);
    add(new THREE.BoxGeometry(0.15, 0.015, 0.26), glow, p.shinR, 0, -0.515, 0.04);

    this.volt = null; // set by Volt power set
  }

  animate(dt, s) {
    const real = s.speed ?? 0;
    // stride amplitude/frequency saturate: above ~25 m/s the legs are a blur anyway
    super.animate(dt, { ...s, speed: Math.min(real, 26) });
    this.volt?.postAnimate(dt, s);
  }
}

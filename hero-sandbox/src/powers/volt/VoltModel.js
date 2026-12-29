import * as THREE from 'three';
import { HeroModel, pbr, rbox, sphere, band, badge, polyShape, isLow } from '../../player/HeroModel.js';

/**
 * Volt's look (original design): charcoal clear-coated pressure suit, bevelled graphite armour panels
 * (shoulders, abdomen, elbows, knees, shins), full cowl with a wrap-around electric-cyan visor and swept temple
 * fins, glowing energy seams down arms/legs/flanks/spine, a raised double-chevron chest badge and glowing soles.
 *
 * animate() runs the base gait, then Volt.postAnimate() overrides it for sprint lean / wall-run / punches.
 */
export const VOLT_ENERGY = 0x33e6ff;
export const VOLT_HOT = 0xb8f6ff;

export class VoltModel extends HeroModel {
  constructor() {
    super({ suit: 0x2f343c, accent: 0x3d434d, skin: 0xc99a78, emissive: VOLT_ENERGY, hair: 0x2f343c, metal: 0.35 }, { body: false });
    const p = this.parts;
    const M = this.materials;
    M.glow.emissiveIntensity = 2.2;
    M.suit.dispose();
    M.accent.dispose();
    M.suit = pbr({ color: 0x2a2f37, roughness: 0.42, metalness: 0.35, clearcoat: 0.7, clearcoatRoughness: 0.3 });
    M.accent = pbr({ color: 0x434a55, roughness: 0.3, metalness: 0.65, clearcoat: 1, clearcoatRoughness: 0.15 });
    this.group.rotation.order = 'YXZ';
    // secondary motion: Volt.postAnimate already banks/leans hard at speed, so keep HeroMotion subtle
    this.motionProfile = { lean: 0.35, bank: 0.3, squash: 0.6, limbLag: 0.45, bob: 0.5, twist: 0.6 };

    // full cowl (head + jaw shell in suit colour), only the chin/mouth shows skin
    this.buildBody({ head: 'suit', hair: null, jaw: 'suit', fore: 'suit', shin: 'suit', hand: 'accent', foot: 'accent' });
    this.part(p.head, sphere(0.1, 1, 1, 1, Math.PI * 2, Math.PI * 0.55, Math.PI * 0.45), 'skin', { p: [0, -0.02, 0.035] });
    // wrap-around visor
    const visor = new THREE.TorusGeometry(0.15, 0.028, isLow() ? 4 : 6, isLow() ? 14 : 22, Math.PI * 1.1);
    this.part(p.neck, visor, 'glow', { p: [0, 0.16, 0], r: [Math.PI / 2, 0, Math.PI * 0.95], s: [1, 1.05, 0.6], shadow: false });
    // cowl crest + swept temple fins (graphite base, glowing edge)
    this.part(p.neck, rbox(0.028, 0.045, 0.2, 0.012), 'accent', { p: [0, 0.275, -0.02], r: [0.15, 0, 0] });
    const fin = new THREE.ConeGeometry(0.035, 0.22, 4).rotateX(-Math.PI / 2 - 0.5);
    this.pair(p.neck, p.neck, fin, 'glow', { p: [0.15, 0.2, -0.06], r: [0, 0.25, 0], shadow: false });
    this.pair(p.neck, p.neck, rbox(0.03, 0.09, 0.12, 0.012), 'accent', { p: [0.142, 0.17, -0.02], r: [0, 0.25, 0] });

    // chest: bevelled backing plate + glowing double chevron
    const plate = polyShape([
      [-0.14, 0.09],
      [0.14, 0.09],
      [0.1, -0.03],
      [0, -0.12],
      [-0.1, -0.03],
    ]);
    this.part(p.chest, badge(plate, 0.008, 0.008), 'accent', { p: [0, 0.07, 0.14], r: [-0.12, 0, 0] });
    const chevron = (w, h, t) =>
      polyShape([
        [-w, h],
        [-w + t, h],
        [0, h - w * 0.9 + t * 0.3],
        [w - t, h],
        [w, h],
        [0, h - w * 0.9 - t * 0.6],
      ]);
    this.part(p.chest, badge(chevron(0.11, 0.07, 0.035), 0.005, 0.003), 'glow', { p: [0, 0.07, 0.158], r: [-0.12, 0, 0], shadow: false });
    this.part(p.chest, badge(chevron(0.07, 0.0, 0.025), 0.005, 0.003), 'glow', { p: [0, 0.07, 0.158], r: [-0.12, 0, 0], shadow: false });
    // segmented abdominal armour
    for (let i = 0; i < 3; i++) this.part(p.torso, rbox(0.17 - i * 0.02, 0.055, 0.05, 0.018), 'accent', { p: [0, 0.23 - i * 0.068, 0.088 + i * 0.004] });
    // glowing belt line, flank seams, spine
    this.part(p.torso, band(0.151, 0.016, 0.64, 0.006), 'glow', { p: [0, 0.03, 0], shadow: false });
    this.pair(p.torso, p.torso, rbox(0.014, 0.4, 0.014, 0.006), 'glow', { p: [0.205, 0.33, 0.0], r: [0, 0, 0.08], shadow: false });
    this.part(p.torso, rbox(0.016, 0.44, 0.014, 0.006), 'glow', { p: [0, 0.36, -0.14], r: [0.1, 0, 0], shadow: false });
    // shoulder caps
    this.pair(p.armL, p.armR, sphere(0.1, 1.05, 0.6, 1, Math.PI * 2, 0, Math.PI / 2), 'accent', { p: [0.0, 0.015, 0] });
    this.pair(p.armL, p.armR, band(0.1, 0.012, 1, 0.004), 'glow', { p: [0.0, 0.012, 0], shadow: false });
    // elbow + forearm guards, knee + shin guards
    this.pair(p.foreL, p.foreR, rbox(0.07, 0.07, 0.05, 0.02), 'accent', { p: [0, 0.0, -0.045] });
    this.pair(p.foreL, p.foreR, rbox(0.105, 0.16, 0.1, 0.03), 'accent', { p: [0, -0.18, 0] });
    this.pair(p.shinL, p.shinR, rbox(0.09, 0.09, 0.05, 0.025), 'accent', { p: [0, 0.0, 0.058] });
    this.pair(p.shinL, p.shinR, rbox(0.075, 0.22, 0.04, 0.018), 'accent', { p: [0, -0.2, 0.05] });
    // limb seams
    const seam = (len) => rbox(0.016, len, 0.016, 0.006).translate(0, -len / 2, 0);
    this.pair(p.armL, p.armR, seam(0.3), 'glow', { p: [0.066, -0.03, 0.0], shadow: false });
    this.pair(p.foreL, p.foreR, seam(0.26), 'glow', { p: [0.052, -0.03, 0.0], shadow: false });
    this.pair(p.legL, p.legR, seam(0.42), 'glow', { p: [0.093, -0.04, 0.0], shadow: false });
    this.pair(p.shinL, p.shinR, seam(0.36), 'glow', { p: [0.066, -0.04, 0.0], shadow: false });
    // aerodynamic boots: heel fin + glowing sole
    this.pair(p.shinL, p.shinR, rbox(0.03, 0.08, 0.1, 0.012), 'accent', { p: [0, -0.4, -0.07], r: [-0.3, 0, 0] });
    this.pair(p.shinL, p.shinR, rbox(0.112, 0.014, 0.252, 0.006), 'glow', { p: [0, -0.485, 0.045], shadow: false });

    this.finalize();
    this.volt = null; // set by Volt power set
  }

  animate(dt, s) {
    const real = s.speed ?? 0;
    // stride amplitude/frequency saturate: above ~25 m/s the legs are a blur anyway
    super.animate(dt, { ...s, speed: Math.min(real, 26) });
    this.volt?.postAnimate(dt, s);
  }

  dispose() {
    for (const m of Object.values(this.materials)) m.dispose?.();
    this.disposeSkins();
  }
}

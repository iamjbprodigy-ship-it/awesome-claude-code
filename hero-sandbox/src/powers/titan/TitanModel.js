import * as THREE from 'three';
import { HeroModel, pbr, rbox, lathe, limb, sphere, cyl, band, isLow } from '../../player/HeroModel.js';

/**
 * Titan's bulky procedural body: slate/obsidian skin cracked with molten-orange veins (canvas emissive map),
 * glowing eyes under a heavy brow, sculpted pecs/abs/traps, bevelled scrap-metal bracers with rivets and a
 * salvaged pauldron chained across the chest, charcoal cloth wraps and a scrap belt with a ring sigil.
 * Same rig as HeroModel, re-proportioned (huge shoulders, hunched torso), all static parts merged into skins.
 *
 *   model.setRage(0..1)       vein/eye glow + subtle swelling
 *   model.titanPose = 'hookL'|'hookR'|'slamUp'|'slamDown'|'clapOpen'|'clap'|'hold'|'club'|'clubSwing'|'charge'|'roar'|null
 *   model.poseBlend           0..1 strength of titanPose (set by power set, eased here)
 */
export class TitanModel extends HeroModel {
  constructor() {
    super({ suit: 0x2b2824, accent: 0x5a4a3c, skin: 0x3b3f45, metal: 0.6 }, { body: false });
    const p = this.parts;

    // ---------- materials ----------
    const { map, emissiveMap } = makeSkinTextures();
    this.skinMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map,
      roughness: 0.82,
      metalness: 0.05,
      emissive: 0xff5a10,
      emissiveMap,
      emissiveIntensity: 0.5,
    });
    this.eyeMat = new THREE.MeshStandardMaterial({ color: 0xffa040, emissive: 0xff7a1a, emissiveIntensity: 2 });
    const wrapMat = this.materials.suit; // charcoal cloth wraps / trousers
    wrapMat.roughness = 0.9;
    wrapMat.metalness = 0;
    const scrapMat = pbr({ color: 0x6b5d50, roughness: 0.5, metalness: 0.8, clearcoat: 0.25, clearcoatRoughness: 0.6 });
    const rustMat = new THREE.MeshStandardMaterial({ color: 0x7a4b2a, roughness: 0.8, metalness: 0.4 });
    this.materials.skin.dispose();
    this.materials.hair.dispose();
    delete this.materials.hair;
    this.materials.skin = this.skinMat;
    this.materials.eye = this.eyeMat;
    this.materials.scrap = scrapMat;
    this.materials.rust = rustMat;
    this.gait = { stride: 1.3, legLen: 0.95 };
    this.motionProfile = { lean: 0.7, bank: 0.6, squash: 0.7, limbLag: 0.8, bob: 0, twist: 0.6 };

    // ---------- re-proportion the rig (before parts are bound) ----------
    p.hips.position.y = 0.92;
    p.legL.position.x = -0.18;
    p.legR.position.x = 0.18;
    p.chest.position.y = 0.36;
    p.neck.position.set(0, 0.66, 0.1);
    p.head.scale.set(0.95, 1.0, 1.0);
    p.armL.position.set(-0.5, 0.6, 0);
    p.armR.position.set(0.5, 0.6, 0);
    p.foreL.position.y = p.foreR.position.y = -0.38;
    p.torso.rotation.x = 0.28; // permanent hunch
    this.baseHunch = 0.28;
    const S = 'skin';

    // ---------- torso ----------
    this.part(
      p.hips,
      lathe(
        [
          [0, -0.2],
          [0.13, -0.19],
          [0.2, -0.13],
          [0.23, -0.03],
          [0.22, 0.07],
          [0.2, 0.12],
        ],
        0.75,
      ),
      'suit',
    );
    this.part(
      p.torso,
      lathe(
        [
          [0.2, -0.05],
          [0.215, 0.08],
          [0.27, 0.22],
          [0.335, 0.36],
          [0.37, 0.48],
          [0.36, 0.58],
          [0.29, 0.68],
          [0.16, 0.74],
          [0.07, 0.76],
        ],
        0.72,
      ),
      S,
    );
    // pecs (on the chest bone so breathing swells them), abs, traps, lats
    this.pair(p.chest, p.chest, sphere(0.17, 1.1, 0.68, 0.5), S, { p: [0.15, 0.1, 0.19], r: [0, 0.22, -0.05] });
    for (let i = 0; i < 3; i++) this.pair(p.torso, p.torso, rbox(0.11, 0.085, 0.07, 0.032), S, { p: [0.062, 0.1 + i * 0.09, 0.19 - i * 0.012] });
    this.part(p.torso, sphere(0.2, 1.8, 0.7, 1.0), S, { p: [0, 0.68, -0.06], r: [0.2, 0, 0] });
    this.pair(p.torso, p.torso, sphere(0.16, 0.6, 1.3, 0.9), S, { p: [0.24, 0.38, -0.05] });

    // ---------- head ----------
    this.part(p.neck, cyl(0.12, 0.16, 0.18), S, { p: [0, -0.02, -0.02] });
    this.part(p.head, sphere(0.13, 1, 1, 1.05), S);
    this.part(p.neck, rbox(0.27, 0.065, 0.11, 0.025), S, { p: [0, 0.17, 0.1], r: [-0.25, 0, 0] }); // brow
    this.part(p.neck, rbox(0.21, 0.11, 0.13, 0.035), S, { p: [0, 0.03, 0.08] }); // jaw
    this.pair(p.neck, p.neck, sphere(0.045, 1.2, 0.8, 1), S, { p: [0.075, 0.08, 0.1] }); // cheekbones
    this.pair(p.neck, p.neck, sphere(0.028), 'eye', { p: [0.055, 0.13, 0.13], shadow: false });

    // ---------- arms ----------
    this.pair(p.armL, p.armR, sphere(0.19, 1, 0.85, 1), S, { p: [0, -0.02, 0] }); // deltoid
    this.pair(p.armL, p.armR, limb(0.44, 0.15, 0.12, 0.03, 1, 0.55), S); // upper arm
    this.pair(p.foreL, p.foreR, limb(0.4, 0.15, 0.11, 0.03, 1, 0.75), S); // forearm
    this.pair(p.foreL, p.foreR, rbox(0.24, 0.22, 0.24, 0.07), S, { p: [0, -0.42, 0] }); // fist
    this.pair(p.foreL, p.foreR, rbox(0.22, 0.07, 0.07, 0.03), S, { p: [0, -0.47, 0.09] }); // knuckles
    // bevelled scrap bracers + rivets + rust ring
    const bracer = lathe([
      [0.14, -0.11],
      [0.165, -0.095],
      [0.168, 0.09],
      [0.15, 0.11],
    ]);
    const rivet = sphere(0.022);
    this.pair(p.foreL, p.foreR, bracer, 'scrap', { p: [0, -0.21, 0] });
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + 0.4;
      this.pair(p.foreL, p.foreR, rivet, 'rust', { p: [Math.cos(a) * 0.168, -0.16, Math.sin(a) * 0.168] });
      this.pair(p.foreL, p.foreR, rivet, 'rust', { p: [Math.cos(a) * 0.168, -0.27, Math.sin(a) * 0.168] });
    }
    this.pair(p.foreL, p.foreR, new THREE.TorusGeometry(0.15, 0.02, isLow() ? 4 : 6, isLow() ? 10 : 14), 'rust', { p: [0, -0.08, 0], r: [Math.PI / 2, 0, 0] });
    // salvaged left pauldron (layered plates) + chain strap across the chest
    this.part(p.armL, rbox(0.36, 0.09, 0.38, 0.03), 'scrap', { p: [-0.04, 0.14, 0], r: [0, 0, 0.35] });
    this.part(p.armL, rbox(0.3, 0.07, 0.32, 0.025), 'scrap', { p: [-0.1, 0.06, 0], r: [0, 0, 0.6] });
    for (const z of [-0.12, 0.12]) this.part(p.armL, rivet, 'rust', { p: [-0.02, 0.19, z] });
    this.part(p.torso, rbox(0.07, 1.0, 0.04, 0.015), 'rust', { p: [0, 0.4, 0.3], r: [0.1, 0, 0.75] });
    for (let i = -3; i <= 3; i++) {
      const t = i * 0.12;
      this.part(p.torso, new THREE.TorusGeometry(0.03, 0.01, 4, 8), 'scrap', { p: [-Math.sin(0.75) * t, 0.4 + Math.cos(0.75) * t, 0.325], r: [0, 0, 0.75 + (i % 2) * 1.57] });
    }

    // ---------- waist ----------
    this.part(p.torso, band(0.215, 0.11, 0.73, 0.022), 'scrap', { p: [0, 0.0, 0] });
    this.part(p.torso, rbox(0.17, 0.13, 0.04, 0.02), 'scrap', { p: [0, 0.0, 0.17] });
    this.part(p.torso, new THREE.TorusGeometry(0.04, 0.011, 5, 12), 'rust', { p: [0, 0.0, 0.192] }); // ring sigil
    this.part(p.hips, rbox(0.3, 0.32, 0.05, 0.02), 'suit', { p: [0, -0.13, 0.19], r: [-0.08, 0, 0] }); // loin wrap
    this.part(p.hips, rbox(0.34, 0.26, 0.05, 0.02), 'suit', { p: [0, -0.1, -0.18], r: [0.1, 0, 0] });

    // ---------- legs ----------
    this.pair(p.legL, p.legR, limb(0.5, 0.165, 0.125, 0.025, 1, 0.45), 'suit');
    this.pair(p.legL, p.legR, band(0.15, 0.05, 1, 0.012), 'suit', { p: [0, -0.36, 0] }); // rolled trouser hem
    this.pair(p.shinL, p.shinR, sphere(0.12), S); // knee
    this.pair(p.shinL, p.shinR, limb(0.44, 0.135, 0.1, 0.03, 1, 0.65), S);
    this.pair(p.shinL, p.shinR, band(0.14, 0.12, 1, 0.012), 'suit', { p: [0, -0.1, 0] }); // shin wraps
    this.pair(p.shinL, p.shinR, band(0.115, 0.08, 1, 0.012), 'suit', { p: [0, -0.3, 0] });
    this.pair(p.shinL, p.shinR, rbox(0.22, 0.11, 0.34, 0.045), S, { p: [0, -0.42, 0.07] }); // bare foot
    this.pair(p.shinL, p.shinR, rbox(0.2, 0.06, 0.09, 0.025), S, { p: [0, -0.445, 0.22] }); // toes

    this.finalize();

    this.rage = 0;
    this.titanPose = null;
    this.poseBlend = 0;
    this._t = 0;
  }

  setRage(r) {
    this.rage = r;
    this.skinMat.emissiveIntensity = 0.35 + r * 3.2 + Math.sin(this._t * (3 + r * 6)) * 0.15 * (0.3 + r);
    this.eyeMat.emissiveIntensity = 1.5 + r * 5;
    this.eyeMat.emissive.setRGB(1, 0.42 + r * 0.25, 0.08 + r * 0.25);
  }

  animate(dt, s) {
    this._t += dt;
    const p = this.parts;
    super.animate(dt, s);

    // lumbering body sway + bob
    if (s.grounded && !s.flying) {
      const k = Math.min((s.speed ?? 0) / 8, 1.3);
      p.torso.rotation.z = Math.sin(this.phase) * 0.09 * k;
      p.hips.position.y = 0.92 - Math.abs(Math.cos(this.phase)) * 0.06 * k;
      p.torso.rotation.x = this.baseHunch + k * 0.1;
      p.armL.rotation.z = -0.22 - k * 0.05;
      p.armR.rotation.z = 0.22 + k * 0.05;
    } else {
      p.torso.rotation.z *= 0.9;
      p.hips.position.y = 0.92;
    }
    // breathing
    p.chest.scale.y = 1 + Math.sin(this._t * 2.2) * 0.025;
    p.chest.scale.z = 1 + Math.sin(this._t * 2.2) * 0.015;

    // ---- custom poses ----
    const pose = this.titanPose;
    const L = (o, prop, v, k = 26) => {
      o.rotation[prop] += (v - o.rotation[prop]) * (1 - Math.exp(-dt * k));
    };
    switch (pose) {
      case 'hookR':
        L(p.armR, 'x', -1.5, 40);
        L(p.armR, 'z', 0.9, 40);
        L(p.foreR, 'x', -0.6, 40);
        L(p.torso, 'y', -0.5, 30);
        break;
      case 'hookL':
        L(p.armL, 'x', -1.5, 40);
        L(p.armL, 'z', -0.9, 40);
        L(p.foreL, 'x', -0.6, 40);
        L(p.torso, 'y', 0.5, 30);
        break;
      case 'slamUp':
      case 'hold':
        L(p.armL, 'x', -2.9);
        L(p.armR, 'x', -2.9);
        L(p.armL, 'z', 0.15);
        L(p.armR, 'z', -0.15);
        L(p.foreL, 'x', -0.5);
        L(p.foreR, 'x', -0.5);
        L(p.torso, 'y', 0);
        if (pose === 'slamUp') L(p.torso, 'x', -0.1);
        break;
      case 'slamDown':
        L(p.armL, 'x', -0.9, 50);
        L(p.armR, 'x', -0.9, 50);
        L(p.armL, 'z', 0.25, 50);
        L(p.armR, 'z', -0.25, 50);
        L(p.foreL, 'x', -0.1, 50);
        L(p.foreR, 'x', -0.1, 50);
        L(p.torso, 'x', 0.75, 40);
        L(p.torso, 'y', 0);
        break;
      case 'clapOpen':
        L(p.armL, 'x', -1.4);
        L(p.armR, 'x', -1.4);
        L(p.armL, 'z', -1.2);
        L(p.armR, 'z', 1.2);
        L(p.foreL, 'x', -0.2);
        L(p.foreR, 'x', -0.2);
        L(p.torso, 'x', -0.05);
        break;
      case 'clap':
        L(p.armL, 'x', -1.55, 60);
        L(p.armR, 'x', -1.55, 60);
        L(p.armL, 'z', 0.5, 60);
        L(p.armR, 'z', -0.5, 60);
        L(p.foreL, 'x', -0.05, 60);
        L(p.foreR, 'x', -0.05, 60);
        L(p.torso, 'x', 0.35, 40);
        break;
      case 'club':
        L(p.armR, 'x', -2.2);
        L(p.armR, 'z', 0.6);
        L(p.foreR, 'x', -1.0);
        L(p.torso, 'y', 0.25);
        break;
      case 'clubSwing':
        L(p.armR, 'x', -1.3, 45);
        L(p.armR, 'z', -0.4, 45);
        L(p.foreR, 'x', -0.1, 45);
        L(p.torso, 'y', -0.6, 35);
        break;
      case 'charge':
        L(p.hips, 'x', 0.35);
        L(p.torso, 'x', 0.55);
        L(p.legL, 'x', -1.0);
        L(p.legR, 'x', -1.0);
        L(p.shinL, 'x', 1.6);
        L(p.shinR, 'x', 1.6);
        L(p.armL, 'x', 0.6);
        L(p.armR, 'x', 0.6);
        L(p.armL, 'z', -0.4);
        L(p.armR, 'z', 0.4);
        break;
      case 'roar':
        L(p.armL, 'x', -0.4);
        L(p.armR, 'x', -0.4);
        L(p.armL, 'z', -1.1);
        L(p.armR, 'z', 1.1);
        L(p.foreL, 'x', -1.4);
        L(p.foreR, 'x', -1.4);
        L(p.torso, 'x', -0.25);
        L(p.neck, 'x', -0.5, 30);
        break;
      default:
        L(p.torso, 'y', 0, 10);
    }
    if (!pose && !(s.grounded && !s.flying)) L(p.torso, 'x', this.baseHunch * 0.5, 8);
    this.titanPose = null;

    // rage swell
    const sw = 1 + this.rage * 0.08;
    p.armL.scale.setScalar(sw);
    p.armR.scale.setScalar(sw);
    p.torso.scale.set(1 + this.rage * 0.06, 1, 1 + this.rage * 0.06);
  }

  dispose() {
    for (const m of Object.values(this.materials)) {
      m.map?.dispose();
      m.emissiveMap?.dispose();
      m.dispose();
    }
    this.disposeSkins();
  }
}

/** Canvas textures: slate skin with mottling + branching molten crack/vein network. */
function makeSkinTextures() {
  const S = 256;
  const mk = () => {
    const c = document.createElement('canvas');
    c.width = c.height = S;
    return c;
  };
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  const base = mk();
  const g = base.getContext('2d');
  g.fillStyle = '#6a707a';
  g.fillRect(0, 0, S, S);
  for (let i = 0; i < 700; i++) {
    const v = 70 + rnd() * 50;
    g.fillStyle = `rgba(${v},${v + 3},${v + 8},0.35)`;
    const r = 2 + rnd() * 9;
    g.beginPath();
    g.arc(rnd() * S, rnd() * S, r, 0, Math.PI * 2);
    g.fill();
  }

  const em = mk();
  const e = em.getContext('2d');
  e.fillStyle = '#000';
  e.fillRect(0, 0, S, S);
  const branch = (x, y, a, len, w, depth) => {
    for (let i = 0; i < len; i++) {
      const nx = x + Math.cos(a) * 4,
        ny = y + Math.sin(a) * 4;
      for (const [ctx, col, ww] of [
        [e, '#ffb060', w],
        [g, '#2a2224', w + 1.2],
      ]) {
        ctx.strokeStyle = col;
        ctx.lineWidth = ww;
        ctx.lineCap = 'round';
        ctx.beginPath();
        // draw wrapped for tiling
        for (const ox of [-S, 0, S])
          for (const oy of [-S, 0, S]) {
            ctx.moveTo(x + ox, y + oy);
            ctx.lineTo(nx + ox, ny + oy);
          }
        ctx.stroke();
      }
      x = nx;
      y = ny;
      a += (rnd() - 0.5) * 0.9;
      w *= 0.97;
      if (depth < 3 && rnd() < 0.1) branch(x, y, a + (rnd() < 0.5 ? 0.9 : -0.9), len * 0.5, w * 0.7, depth + 1);
    }
  };
  for (let i = 0; i < 9; i++) branch(rnd() * S, rnd() * S, rnd() * Math.PI * 2, 18 + rnd() * 20, 2.6, 0);
  // soft glow halo
  const sharp = mk();
  sharp.getContext('2d').drawImage(em, 0, 0);
  e.filter = 'blur(3px)';
  e.globalCompositeOperation = 'lighter';
  e.globalAlpha = 0.6;
  e.drawImage(sharp, 0, 0);

  const map = new THREE.CanvasTexture(base);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  const emissiveMap = new THREE.CanvasTexture(em);
  emissiveMap.colorSpace = THREE.SRGBColorSpace;
  emissiveMap.wrapS = emissiveMap.wrapT = THREE.RepeatWrapping;
  return { map, emissiveMap };
}

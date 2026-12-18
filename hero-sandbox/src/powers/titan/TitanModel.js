import * as THREE from 'three';
import { HeroModel } from '../../player/HeroModel.js';

/**
 * Titan's bulky procedural body: slate/obsidian skin cracked with molten-orange veins
 * (canvas emissive map), glowing eyes, armour-scrap bracers, charcoal wraps.
 * Built on top of the shared HeroModel rig, then re-proportioned (huge shoulders, hunched torso).
 *
 *   model.setRage(0..1)       vein/eye glow + subtle swelling
 *   model.titanPose = 'hookL'|'hookR'|'slamUp'|'slamDown'|'clapOpen'|'clap'|'hold'|'club'|'clubSwing'|'charge'|'roar'|null
 *   model.poseBlend           0..1 strength of titanPose (set by power set, eased here)
 */
export class TitanModel extends HeroModel {
  constructor() {
    super({ suit: 0x2b2824, accent: 0x5a4a3c, skin: 0x3b3f45, metal: 0.6 });
    const p = this.parts;

    // ---------- materials ----------
    const { map, emissiveMap } = makeSkinTextures();
    this.skinMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map,
      roughness: 0.85,
      metalness: 0.05,
      emissive: 0xff5a10,
      emissiveMap,
      emissiveIntensity: 0.5,
    });
    this.eyeMat = new THREE.MeshStandardMaterial({ color: 0xffa040, emissive: 0xff7a1a, emissiveIntensity: 2 });
    const wrapMat = this.materials.suit; // charcoal cloth wraps / trousers
    const scrapMat = new THREE.MeshStandardMaterial({ color: 0x6b5d50, roughness: 0.55, metalness: 0.75 });
    const rustMat = new THREE.MeshStandardMaterial({ color: 0x7a4b2a, roughness: 0.8, metalness: 0.4 });
    this.materials.skin.dispose();
    this.materials.skin = this.skinMat;
    this.materials.eye = this.eyeMat;
    this.materials.scrap = scrapMat;
    this.materials.rust = rustMat;

    const meshOf = (pivot) => pivot.children.find((c) => c.isMesh);
    const add = (geo, mat, parent, x, y, z) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.castShadow = true;
      parent.add(m);
      return m;
    };

    // ---------- re-proportion ----------
    // chest: massive, bare skin
    p.chest.material = this.skinMat;
    p.chest.scale.set(1.55, 1.15, 1.45);
    p.chest.position.y = 0.36;
    // pecs / traps slabs
    add(new THREE.BoxGeometry(0.34, 0.22, 0.12), this.skinMat, p.torso, -0.19, 0.5, 0.2).rotation.z = 0.08;
    add(new THREE.BoxGeometry(0.34, 0.22, 0.12), this.skinMat, p.torso, 0.19, 0.5, 0.2).rotation.z = -0.08;
    const traps = add(new THREE.BoxGeometry(0.62, 0.16, 0.3), this.skinMat, p.torso, 0, 0.72, -0.04);
    traps.rotation.x = 0.2;
    // abs block
    add(new THREE.BoxGeometry(0.5, 0.26, 0.32), this.skinMat, p.torso, 0, 0.12, 0.03);
    // permanent hunch (torso is not animated by base rig)
    p.torso.rotation.x = 0.28;
    this.baseHunch = 0.28;

    // head: smaller, heavy brow, glowing eyes, no hair
    p.head.material = this.skinMat;
    p.head.scale.set(0.95, 1.0, 1.0);
    const hair = p.neck.children.find((c) => c.isMesh && c !== p.head);
    if (hair) hair.visible = false;
    p.neck.position.set(0, 0.66, 0.1);
    const brow = add(new THREE.BoxGeometry(0.26, 0.06, 0.1), this.skinMat, p.neck, 0, 0.17, 0.1);
    brow.rotation.x = -0.25;
    add(new THREE.BoxGeometry(0.2, 0.09, 0.12), this.skinMat, p.neck, 0, 0.03, 0.08); // jaw
    add(new THREE.SphereGeometry(0.028, 8, 6), this.eyeMat, p.neck, -0.055, 0.13, 0.13);
    add(new THREE.SphereGeometry(0.028, 8, 6), this.eyeMat, p.neck, 0.055, 0.13, 0.13);
    // neck trunk
    add(new THREE.CylinderGeometry(0.11, 0.15, 0.16, 8), this.skinMat, p.neck, 0, -0.02, -0.02);

    // arms: huge, wide-set, bare
    p.armL.position.set(-0.5, 0.6, 0);
    p.armR.position.set(0.5, 0.6, 0);
    for (const [arm, fore] of [
      [p.armL, p.foreL],
      [p.armR, p.foreR],
    ]) {
      const up = meshOf(arm);
      up.material = this.skinMat;
      up.scale.set(2.0, 1.15, 2.0);
      const lo = meshOf(fore);
      lo.material = this.skinMat;
      lo.scale.set(2.1, 1.1, 2.1);
      fore.position.y = -0.38;
      // deltoid
      add(new THREE.SphereGeometry(0.17, 10, 8), this.skinMat, arm, 0, -0.02, 0).scale.set(1, 0.85, 1);
      // fist
      add(new THREE.BoxGeometry(0.22, 0.2, 0.22), this.skinMat, fore, 0, -0.4, 0);
      // scrap bracer + rivets
      const br = add(new THREE.CylinderGeometry(0.15, 0.14, 0.2, 8), scrapMat, fore, 0, -0.2, 0);
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + 0.4;
        add(new THREE.SphereGeometry(0.022, 5, 4), rustMat, br, Math.cos(a) * 0.15, 0.05, Math.sin(a) * 0.15);
      }
      add(new THREE.TorusGeometry(0.15, 0.02, 4, 10), rustMat, fore, 0, -0.1, 0).rotation.x = Math.PI / 2;
    }
    // left pauldron (salvaged plate) chained across chest
    const paul = add(new THREE.BoxGeometry(0.34, 0.08, 0.36), scrapMat, p.armL, -0.04, 0.12, 0);
    paul.rotation.z = 0.35;
    const strap = add(new THREE.BoxGeometry(0.06, 0.95, 0.04), rustMat, p.torso, 0, 0.42, 0.24);
    strap.rotation.z = 0.75;

    // legs: thick, shorter-looking, wrapped in charcoal cloth
    p.hips.position.y = 0.92;
    p.legL.position.x = -0.18;
    p.legR.position.x = 0.18;
    for (const [leg, shin] of [
      [p.legL, p.shinL],
      [p.legR, p.shinR],
    ]) {
      const th = meshOf(leg);
      th.material = wrapMat;
      th.scale.set(1.7, 1.0, 1.7);
      const sh = meshOf(shin);
      sh.material = this.skinMat;
      sh.scale.set(1.75, 1.0, 1.75);
      // cloth wraps at shin + bare foot
      add(new THREE.CylinderGeometry(0.15, 0.14, 0.12, 8), wrapMat, shin, 0, -0.08, 0);
      add(new THREE.BoxGeometry(0.2, 0.1, 0.32), this.skinMat, shin, 0, -0.55, 0.07);
    }
    // waist: heavy scrap belt + loin wrap
    const belt = this.parts.torso.children.find((c) => c.isMesh && c.material === this.materials.accent);
    if (belt) {
      belt.material = scrapMat;
      belt.scale.set(1.55, 1.1, 1.45);
    }
    add(new THREE.BoxGeometry(0.3, 0.32, 0.05), wrapMat, p.hips, 0, -0.12, 0.2).rotation.x = -0.08;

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
    // heavier, slower cadence on the ground
    const heavy = { ...s, speed: (s.speed ?? 0) * 0.62 };
    super.animate(dt, heavy);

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
    p.chest.scale.y = 1.15 + Math.sin(this._t * 2.2) * 0.02;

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
    this.group.traverse((o) => {
      if (o.isMesh) o.geometry?.dispose();
    });
    for (const m of Object.values(this.materials)) {
      m.map?.dispose();
      m.emissiveMap?.dispose();
      m.dispose();
    }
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

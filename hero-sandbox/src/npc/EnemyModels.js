import * as THREE from 'three';
import { HeroModel } from '../player/HeroModel.js';
import { skinHero } from '../player/HeroSkin.js';

/**
 * Procedural enemy models (original designs, no external IP).
 *  - makeThug(): "Rift Syndicate" street enforcer — skinned body (public/assets/heroes/thug.glb) on the HeroModel rig,
 *    dark jacket, crimson accents, visor + energy pistol.
 *  - makeMech(scale, palette): bipedal robot. scale 1 = "Warden" (2.5 m), scale ~3.2 = "Colossus" boss (8 m).
 *    Feet at y=0, front = +Z. Returns { group, parts, materials, animate(dt, speed, t), muzzle(out), eye(out), core }
 */
const SKINS = [0xf1c7a5, 0xd8a27c, 0xb57a52, 0x8a5634, 0x5e3a22];

export function makeThug() {
  const model = new HeroModel({
    suit: 0x1d1f26,
    accent: 0x9e1730,
    skin: SKINS[(Math.random() * SKINS.length) | 0],
    hair: 0x141414,
  });
  const p = model.parts;
  const visor = new THREE.Mesh(
    new THREE.BoxGeometry(0.26, 0.06, 0.05),
    new THREE.MeshBasicMaterial({ color: 0xff2a4a }),
  );
  visor.position.set(0, 0.14, 0.13);
  p.neck.add(visor);
  model.visor = visor;
  // energy pistol in right hand
  const gun = new THREE.Group();
  const gm = new THREE.MeshStandardMaterial({ color: 0x2b2b30, metalness: 0.7, roughness: 0.35 });
  const barrel = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.09, 0.32), gm);
  barrel.position.set(0, 0, 0.1);
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.14, 0.07), gm);
  grip.position.set(0, -0.08, -0.02);
  const glow = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.03, 0.2), new THREE.MeshBasicMaterial({ color: 0xff3355 }));
  glow.position.set(0, 0.05, 0.1);
  gun.add(barrel, grip, glow);
  gun.rotation.x = Math.PI / 2; // point along the forearm
  gun.position.set(0, -0.36, 0.02);
  p.foreR.add(gun);
  model.gun = gun;
  model.group.traverse((o) => {
    if (o.isMesh) o.castShadow = true;
  });
  // skinned body (shared geometry + texture); the gun and visor ride the skeleton. Falls back to the mannequin.
  skinHero(model, 'thug');
  return model;
}

const _mechCache = new Map();
function mechMats(palette) {
  const key = JSON.stringify(palette);
  if (_mechCache.has(key)) return _mechCache.get(key);
  const m = {
    armor: new THREE.MeshStandardMaterial({ color: palette.armor, metalness: 0.75, roughness: 0.38 }),
    frame: new THREE.MeshStandardMaterial({ color: palette.frame, metalness: 0.6, roughness: 0.5 }),
    trim: new THREE.MeshStandardMaterial({ color: palette.trim, metalness: 0.5, roughness: 0.4 }),
    glow: new THREE.MeshStandardMaterial({ color: palette.glow, emissive: palette.glow, emissiveIntensity: 2.5 }),
    eye: new THREE.MeshBasicMaterial({ color: palette.eye }),
  };
  _mechCache.set(key, m);
  return m;
}
const _geoCache = new Map();
function box(x, y, z) {
  const k = `${x},${y},${z}`;
  if (!_geoCache.has(k)) _geoCache.set(k, new THREE.BoxGeometry(x, y, z));
  return _geoCache.get(k);
}

export const WARDEN_PALETTE = { armor: 0x5b6470, frame: 0x24272d, trim: 0xd98b1c, glow: 0x33d6ff, eye: 0xff3322 };
export const COLOSSUS_PALETTE = { armor: 0x3d3550, frame: 0x17151d, trim: 0x8b1fd6, glow: 0xc03bff, eye: 0xff2266 };

export function makeMech(palette = WARDEN_PALETTE, boss = false) {
  const M = mechMats(palette);
  const g = new THREE.Group();
  const root = new THREE.Group(); // scaled by caller
  g.add(root);
  const mesh = (geo, mat, parent, x, y, z) => {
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
  const hips = pivot(root, 0, 1.12, 0);
  mesh(box(0.8, 0.3, 0.55), M.frame, hips, 0, 0, 0);
  const torso = pivot(hips, 0, 0.15, 0);
  mesh(box(1.25, 0.95, 0.85), M.armor, torso, 0, 0.6, 0);
  mesh(box(1.0, 0.25, 0.7), M.frame, torso, 0, 0.05, 0);
  mesh(box(0.9, 0.12, 0.05), M.trim, torso, 0, 0.92, 0.44);
  const core = mesh(new THREE.IcosahedronGeometry(0.17, 1), M.glow, torso, 0, 0.6, 0.44);
  const head = pivot(torso, 0, 1.12, 0.05);
  mesh(box(0.5, 0.36, 0.5), M.armor, head, 0, 0.1, 0);
  const eye = mesh(box(0.38, 0.08, 0.04), M.eye, head, 0, 0.13, 0.26);
  // shoulders + arms
  const armL = pivot(torso, -0.78, 0.9, 0);
  const armR = pivot(torso, 0.78, 0.9, 0);
  for (const [arm, s] of [[armL, -1], [armR, 1]]) {
    mesh(box(0.5, 0.4, 0.6), M.armor, arm, s * 0.08, 0.05, 0);
    mesh(box(0.28, 0.6, 0.28), M.frame, arm, s * 0.05, -0.4, 0);
    const fore = pivot(arm, s * 0.05, -0.72, 0);
    mesh(box(0.36, 0.62, 0.38), M.armor, fore, 0, -0.28, 0.02);
    mesh(box(0.3, 0.1, 0.32), M.trim, fore, 0, -0.62, 0.02);
    arm.userData.fore = fore;
  }
  // rocket pod on right shoulder
  const pod = pivot(torso, 0.62, 1.25, -0.05);
  mesh(box(0.5, 0.36, 0.6), M.frame, pod, 0, 0, 0);
  for (let i = 0; i < 4; i++) mesh(box(0.1, 0.1, 0.04), M.glow, pod, -0.12 + (i % 2) * 0.24, -0.07 + Math.floor(i / 2) * 0.14, 0.31);
  let pod2 = null;
  if (boss) {
    pod2 = pivot(torso, -0.62, 1.25, -0.05);
    mesh(box(0.5, 0.36, 0.6), M.frame, pod2, 0, 0, 0);
    for (let i = 0; i < 4; i++) mesh(box(0.1, 0.1, 0.04), M.glow, pod2, -0.12 + (i % 2) * 0.24, -0.07 + Math.floor(i / 2) * 0.14, 0.31);
    // spine fins
    for (let i = 0; i < 3; i++) mesh(box(0.08, 0.35, 0.3), M.trim, torso, 0, 0.5 + i * 0.3, -0.5);
  }
  // legs
  const legL = pivot(hips, -0.32, -0.05, 0);
  const legR = pivot(hips, 0.32, -0.05, 0);
  for (const leg of [legL, legR]) {
    mesh(box(0.36, 0.55, 0.42), M.armor, leg, 0, -0.27, 0);
    const shin = pivot(leg, 0, -0.55, 0);
    mesh(box(0.3, 0.5, 0.36), M.frame, shin, 0, -0.25, 0);
    mesh(box(0.42, 0.12, 0.62), M.armor, shin, 0, -0.5, 0.08);
    leg.userData.shin = shin;
  }

  const parts = { root, hips, torso, head, eye, core, armL, armR, legL, legR, pod, pod2 };
  let phase = 0;
  return {
    group: g,
    parts,
    materials: M,
    core,
    animate(dt, speed, opts = {}) {
      const k = Math.min(speed / 2.5, 1);
      phase += dt * (1.5 + speed * 1.6) / (opts.scale ?? 1);
      const sw = Math.sin(phase) * 0.55 * k;
      legL.rotation.x = sw;
      legR.rotation.x = -sw;
      legL.userData.shin.rotation.x = Math.max(0, -Math.cos(phase)) * 0.7 * k;
      legR.userData.shin.rotation.x = Math.max(0, Math.cos(phase)) * 0.7 * k;
      hips.position.y = 1.12 - Math.abs(Math.cos(phase)) * 0.05 * k;
      torso.rotation.z = Math.sin(phase) * 0.04 * k;
      const aim = opts.aim ?? 0;
      armR.rotation.x = -sw * 0.5 * (1 - aim) - 1.5 * aim;
      armL.rotation.x = sw * 0.5 * (1 - (opts.aimL ?? 0)) - 1.5 * (opts.aimL ?? 0);
      armR.userData.fore.rotation.x = -0.25;
      armL.userData.fore.rotation.x = -0.25;
      if (opts.raise) {
        armL.rotation.x = armR.rotation.x = -2.6 * opts.raise;
      }
      if (opts.stomp) legR.rotation.x = -1.1 * opts.stomp;
      core.scale.setScalar(1 + Math.sin(phase * 3) * 0.08);
    },
    muzzle(out) {
      return pod.getWorldPosition(out);
    },
    eyePos(out) {
      return eye.getWorldPosition(out);
    },
  };
}

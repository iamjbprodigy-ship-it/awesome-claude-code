import * as THREE from 'three';
import { HeroModel } from '../../player/HeroModel.js';

/**
 * Paragon's look: deep navy suit, white gauntlets/boots, gold belt + 12-ray sunburst emblem,
 * short white cape with gold trim (procedural cloth: spring-driven segment chain + flutter),
 * and eyes that glow when heat vision charges.
 *
 * Extra poses (set model.pose every frame while active):
 *   'punchL' | 'punchR' | 'uppercut' | 'beam' | 'breath' | 'charge' | 'smash' | 'dive' | 'lift'
 * model.eyeGlow (0..1) drives eye emissive.  model.hero must be set for velocity-driven cape.
 */
const ROWS = 8;
const COLS = 4;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _d = new THREE.Vector3();

export class ParagonModel extends HeroModel {
  constructor() {
    super({ suit: 0x13235c, accent: 0xe9edf5, skin: 0xd9a582, hair: 0x15110e, metal: 0.15 });
    this.hero = null;
    this.eyeGlow = 0;
    this.time = 0;
    const p = this.parts;
    this.disposables = [];
    const track = (x) => (this.disposables.push(x), x);

    const gold = track(new THREE.MeshStandardMaterial({ color: 0xf2b630, roughness: 0.3, metalness: 0.75, emissive: 0x6a3d00, emissiveIntensity: 0.35 }));
    const white = this.materials.accent;
    this.materials.gold = gold;

    // gold belt overlay
    const belt = new THREE.Mesh(track(new THREE.BoxGeometry(0.44, 0.07, 0.28)), gold);
    belt.position.set(0, 0.02, 0);
    p.torso.add(belt);

    // sunburst emblem (12 rays) on chest front, with white core
    const shape = new THREE.Shape();
    const rays = 12;
    for (let i = 0; i <= rays * 2; i++) {
      const a = (i / (rays * 2)) * Math.PI * 2 + Math.PI / 2;
      const r = i % 2 === 0 ? 0.12 : 0.065;
      const x = Math.cos(a) * r,
        y = Math.sin(a) * r;
      if (i === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    }
    const emblem = new THREE.Mesh(track(new THREE.ShapeGeometry(shape)), gold);
    emblem.position.set(0, 0.4, 0.142);
    p.torso.add(emblem);
    const core = new THREE.Mesh(track(new THREE.CircleGeometry(0.045, 16)), white);
    core.position.set(0, 0.4, 0.144);
    p.torso.add(core);

    // gold cuffs on gauntlets and boot tops
    const cuffGeo = track(new THREE.CylinderGeometry(0.075, 0.075, 0.05, 10));
    for (const f of [p.foreL, p.foreR]) {
      const c = new THREE.Mesh(cuffGeo, gold);
      c.position.set(0, -0.03, 0);
      f.add(c);
    }
    const bootGeo = track(new THREE.CylinderGeometry(0.09, 0.09, 0.05, 10));
    for (const s of [p.shinL, p.shinR]) {
      const c = new THREE.Mesh(bootGeo, gold);
      c.position.set(0, -0.03, 0);
      s.add(c);
    }
    // shoulder clasps for the cape
    const claspGeo = track(new THREE.SphereGeometry(0.04, 8, 6));
    for (const x of [-0.2, 0.2]) {
      const c = new THREE.Mesh(claspGeo, gold);
      c.position.set(x, 0.6, 0.12);
      p.torso.add(c);
    }

    // eyes (children of head mesh; head mesh is scaled (1,1.15,1.05))
    this.eyeMat = track(new THREE.MeshStandardMaterial({ color: 0x9fd4ff, emissive: 0xff3a10, emissiveIntensity: 0, roughness: 0.2 }));
    const eyeGeo = track(new THREE.SphereGeometry(0.02, 8, 6));
    this.eyes = [-0.048, 0.048].map((x) => {
      const e = new THREE.Mesh(eyeGeo, this.eyeMat);
      e.position.set(x, 0.015, 0.122);
      p.head.add(e);
      return e;
    });
    // additive glow sprites around eyes (hidden until heat vision)
    this.glowMat = track(
      new THREE.MeshBasicMaterial({ color: 0xff5a1a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    const glowGeo = track(new THREE.SphereGeometry(0.045, 8, 6));
    for (const e of this.eyes) {
      const g = new THREE.Mesh(glowGeo, this.glowMat);
      e.add(g);
    }

    // ---- cape ----
    this.capeW = 0.5;
    this.capeLen = 0.95;
    const nVerts = (ROWS + 1) * (COLS + 1);
    const pos = new Float32Array(nVerts * 3);
    const uv = new Float32Array(nVerts * 2);
    const idx = [];
    for (let r = 0; r <= ROWS; r++)
      for (let c = 0; c <= COLS; c++) {
        const i = r * (COLS + 1) + c;
        uv[i * 2] = c / COLS;
        uv[i * 2 + 1] = 1 - r / ROWS;
        if (r < ROWS && c < COLS) {
          const a = i,
            b = i + 1,
            d = i + COLS + 1,
            e = d + 1;
          idx.push(a, d, b, b, d, e);
        }
      }
    const capeGeo = track(new THREE.BufferGeometry());
    capeGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    capeGeo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    capeGeo.setIndex(idx);
    // canvas texture: white with gold trim at the hem and sides
    const cv = document.createElement('canvas');
    cv.width = 64;
    cv.height = 128;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#eef1f7';
    cx.fillRect(0, 0, 64, 128);
    cx.fillStyle = '#e3a92a';
    cx.fillRect(0, 116, 64, 12);
    cx.fillRect(0, 0, 4, 128);
    cx.fillRect(60, 0, 4, 128);
    const tex = track(new THREE.CanvasTexture(cv));
    tex.colorSpace = THREE.SRGBColorSpace;
    const capeMat = track(new THREE.MeshStandardMaterial({ map: tex, side: THREE.DoubleSide, roughness: 0.75 }));
    this.cape = new THREE.Mesh(capeGeo, capeMat);
    this.cape.castShadow = true;
    this.cape.frustumCulled = false;
    this.cape.position.set(0, 0.6, -0.15);
    p.torso.add(this.cape);
    this.capeAng = new Float32Array(ROWS).fill(0.1);
    this.capeAngV = new Float32Array(ROWS);
    this._updateCape(0, 0.1, 0);
  }

  _updateCape(dt, target, flutter) {
    const ang = this.capeAng,
      vel = this.capeAngV;
    // per-segment damped springs, lower segments lag more (cloth-like follow-through)
    for (let r = 0; r < ROWS; r++) {
      const goal = r === 0 ? target : ang[r - 1] + (target - ang[r - 1]) * 0.35;
      const k = 90 - r * 7;
      const c = 11 - r * 0.6;
      if (dt > 0) {
        vel[r] += ((goal - ang[r]) * k - vel[r] * c) * dt;
        ang[r] += vel[r] * dt;
      }
      ang[r] = THREE.MathUtils.clamp(ang[r], 0.04, 1.62);
    }
    const pos = this.cape.geometry.attributes.position.array;
    const seg = this.capeLen / ROWS;
    let y = 0,
      z = 0;
    const t = this.time;
    for (let r = 0; r <= ROWS; r++) {
      if (r > 0) {
        const a = ang[r - 1] + Math.sin(t * 11 - r * 0.9) * flutter * (r / ROWS) * 0.35;
        y -= Math.cos(a) * seg;
        z -= Math.sin(a) * seg;
      }
      const v = r / ROWS;
      const w = this.capeW * (1 + v * 0.35);
      for (let c = 0; c <= COLS; c++) {
        const i = (r * (COLS + 1) + c) * 3;
        const u = c / COLS - 0.5;
        pos[i] = u * w;
        pos[i + 1] = y + Math.abs(u) * 0.04 * (1 - v);
        pos[i + 2] = z - Math.abs(u) * 0.05 * (1 - v) + Math.sin(t * 13 + c * 1.7 + r * 0.8) * flutter * v * 0.07;
      }
    }
    this.cape.geometry.attributes.position.needsUpdate = true;
    this.cape.geometry.computeVertexNormals();
  }

  animate(dt, s) {
    const custom = this.pose;
    const builtin = custom === 'smash' || custom === 'charge' || custom === 'fly' || custom === 'punch';
    if (!builtin) this.pose = null;
    super.animate(dt, s);
    this.time += dt;
    const p = this.parts;
    switch (custom) {
      case 'punchR':
        p.armR.rotation.set(-1.6, 0, 0.1);
        p.foreR.rotation.x = 0;
        p.armL.rotation.x = -0.4;
        p.foreL.rotation.x = -1.6;
        p.torso.rotation.y = -0.35;
        break;
      case 'punchL':
        p.armL.rotation.set(-1.6, 0, -0.1);
        p.foreL.rotation.x = 0;
        p.armR.rotation.x = -0.4;
        p.foreR.rotation.x = -1.6;
        p.torso.rotation.y = 0.35;
        break;
      case 'uppercut':
        p.armR.rotation.set(-2.6, 0, 0.15);
        p.foreR.rotation.x = -0.3;
        p.torso.rotation.y = -0.5;
        p.legL.rotation.x = -0.5;
        break;
      case 'beam':
      case 'breath':
        p.armL.rotation.x = p.armR.rotation.x = -0.25;
        p.armL.rotation.z = -0.35;
        p.armR.rotation.z = 0.35;
        p.foreL.rotation.x = p.foreR.rotation.x = -0.6;
        break;
      case 'dive':
        p.hips.rotation.x = 1.5;
        p.armL.rotation.set(-3.0, 0, -0.1);
        p.armR.rotation.set(-3.0, 0, 0.1);
        p.foreL.rotation.x = p.foreR.rotation.x = 0;
        p.neck.rotation.x = -1.1;
        break;
      case 'lift':
        p.armL.rotation.set(-3.0, 0, -0.25);
        p.armR.rotation.set(-3.0, 0, 0.25);
        p.foreL.rotation.x = p.foreR.rotation.x = -0.2;
        break;
      default:
        p.torso.rotation.y *= Math.exp(-dt * 10);
    }

    // eye glow
    this.eyeMat.emissiveIntensity = this.eyeGlow * 6;
    this.glowMat.opacity = this.eyeGlow * 0.85;
    for (const e of this.eyes) e.scale.setScalar(1 + this.eyeGlow * 0.4);

    // cape target angle from relative wind (velocity) in torso space
    let target = 0.12,
      flutter = 0.15;
    const h = this.hero;
    if (h) {
      const v = h.velocity;
      const sp = v.length();
      // trailing direction in world: gravity + reverse airflow
      const wind = Math.min(sp / 10, 3);
      _d.set(-v.x, -v.y, -v.z)
        .normalize()
        .multiplyScalar(wind)
        .add({ x: 0, y: -1, z: 0 });
      if (_d.lengthSq() < 1e-6) _d.set(0, -1, 0);
      _d.normalize();
      p.torso.updateWorldMatrix(true, false);
      _q.setFromRotationMatrix(_m.extractRotation(p.torso.matrixWorld)).invert();
      _d.applyQuaternion(_q);
      // backward is local -Z; angle measured from straight down toward back
      target = Math.atan2(-_d.z, -_d.y);
      if (!Number.isFinite(target)) target = 0.12;
      flutter = Math.min(0.15 + sp / 25, 1.6);
    }
    this._updateCape(Math.min(dt, 1 / 30), THREE.MathUtils.clamp(target, 0.06, 1.55), flutter);
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
  }
}

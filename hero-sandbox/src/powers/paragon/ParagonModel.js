import * as THREE from 'three';
import { HeroModel, pbr, rbox, lathe, sphere, cyl, band, badge, starShape, polyShape, isHigh, isLow } from '../../player/HeroModel.js';

/**
 * Paragon's look (original design): deep navy suit with a soft sheen and darker layered side panels, white
 * gloss gauntlets/boots with flared cuffs, polished gold belt / trims / cape clasps, a raised white shield badge
 * carrying a 12-ray gold sunburst, and a white cape with gold trim (verlet cloth driven by HeroMotion).
 * Eyes glow when heat vision charges.
 *
 * Extra poses (set model.pose every frame while active):
 *   'punchL' | 'punchR' | 'uppercut' | 'beam' | 'breath' | 'charge' | 'smash' | 'dive' | 'lift'
 * model.eyeGlow (0..1) drives eye emissive.  model.hero must be set for the fallback velocity-driven cape.
 * model.capeSpec / model.cape: read by HeroMotion's cloth; model.capeDriven=true once HeroMotion owns the cape.
 */
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _d = new THREE.Vector3();

export class ParagonModel extends HeroModel {
  constructor() {
    super({ suit: 0x13235c, accent: 0xe9edf5, skin: 0xd9a582, hair: 0x15110e, metal: 0.15 }, { body: false });
    this.hero = null;
    this.eyeGlow = 0;
    this.time = 0;
    const p = this.parts;
    this.disposables = [];
    const track = (x) => (this.disposables.push(x), x);

    // ---- materials
    const M = this.materials;
    M.suit.dispose();
    M.accent.dispose();
    M.suit = track(pbr({ color: 0x14245e, roughness: 0.52, metalness: 0.12, sheen: 0.7, sheenColor: 0x6d8cff }));
    M.dark = track(pbr({ color: 0x0a1434, roughness: 0.6, metalness: 0.15, sheen: 0.4, sheenColor: 0x3550b0 }));
    M.accent = track(pbr({ color: 0xeef1f7, roughness: 0.3, metalness: 0.05, clearcoat: 0.6, clearcoatRoughness: 0.2 }));
    M.gold = track(
      pbr({ color: 0xf2b630, roughness: 0.26, metalness: 0.9, emissive: 0x6a3d00, emissiveIntensity: 0.3, clearcoat: 1, clearcoatRoughness: 0.12 }),
    );
    this.eyeMat = track(new THREE.MeshStandardMaterial({ color: 0x9fd4ff, emissive: 0xff3a10, emissiveIntensity: 0, roughness: 0.2 }));
    this.glowMat = track(
      new THREE.MeshBasicMaterial({ color: 0xff5a1a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    M.eye = this.eyeMat;
    M.eyeGlow = this.glowMat;

    // ---- body: navy suit, white gloves + boots
    this.buildBody({ fore: 'accent', hand: 'accent', shin: 'accent', foot: 'accent' });

    // layered suit: darker flank panels + outer-leg stripes + inner-arm panels
    this.pair(p.torso, p.torso, rbox(0.035, 0.4, 0.17, 0.014), 'dark', { p: [0.192, 0.27, 0.0], r: [0, 0, 0.1] });
    this.pair(p.legL, p.legR, rbox(0.03, 0.38, 0.075, 0.012), 'dark', { p: [0.088, -0.24, 0.0] });
    this.pair(p.armL, p.armR, rbox(0.026, 0.22, 0.06, 0.01), 'dark', { p: [-0.058, -0.19, 0.0] });
    // gold piping over the shoulders
    this.pair(p.torso, p.torso, rbox(0.17, 0.016, 0.022, 0.007), 'gold', { p: [0.2, 0.612, 0.09], r: [0, -0.35, -0.42] });

    // chest emblem: raised white shield badge + gold sunburst + white core
    const shield = polyShape([
      [0, 0.125],
      [0.118, 0.085],
      [0.108, -0.035],
      [0, -0.128],
      [-0.108, -0.035],
      [-0.118, 0.085],
    ]);
    this.part(p.chest, badge(shield, 0.008, 0.007), 'accent', { p: [0, 0.095, 0.142], r: [-0.12, 0, 0] });
    this.part(p.chest, badge(starShape(12, 0.088, 0.052), 0.006, 0.004), 'gold', { p: [0, 0.1, 0.16], r: [-0.12, 0, 0] });
    this.part(p.chest, cyl(0.032, 0.034, 0.012), 'accent', { p: [0, 0.1, 0.172], r: [Math.PI / 2 - 0.12, 0, 0] });
    this.part(p.chest, band(0.045, 0.01, 1, 0.004), 'gold', { p: [0, 0.1, 0.17], r: [Math.PI / 2 - 0.12, 0, 0] });

    // gold belt with sunburst buckle
    this.part(p.torso, band(0.152, 0.055, 0.66, 0.012), 'gold', { p: [0, 0.0, 0.0] });
    this.part(p.torso, rbox(0.1, 0.07, 0.03, 0.012), 'gold', { p: [0, 0.0, 0.103] });
    this.part(p.torso, badge(starShape(8, 0.026, 0.015), 0.004, 0.002), 'accent', { p: [0, 0.0, 0.118] });

    // gauntlets: flared white cuffs with gold rims
    const cuff = lathe([
      [0.05, -0.085],
      [0.07, -0.02],
      [0.082, 0.0],
      [0.074, 0.01],
    ]);
    this.pair(p.foreL, p.foreR, cuff, 'accent', { p: [0, -0.02, 0], r: [0.1, 0, 0] });
    this.pair(p.foreL, p.foreR, band(0.08, 0.012, 1, 0.005), 'gold', { p: [0, -0.016, 0.006], r: [0.1, 0, 0] });
    // boots: flared tops with gold rims, sole + heel
    const bootTop = lathe([
      [0.064, -0.1],
      [0.082, -0.03],
      [0.094, -0.005],
      [0.086, 0.006],
    ]);
    this.pair(p.shinL, p.shinR, bootTop, 'accent', { p: [0, -0.1, 0.004], r: [0.08, 0, 0] });
    this.pair(p.shinL, p.shinR, band(0.092, 0.012, 1, 0.005), 'gold', { p: [0, -0.104, 0.01], r: [0.08, 0, 0] });
    this.pair(p.shinL, p.shinR, rbox(0.115, 0.02, 0.255, 0.008), 'dark', { p: [0, -0.48, 0.045] });

    // cape collar (white, wraps the back of the neck) + round gold clasps
    this.part(p.torso, new THREE.TorusGeometry(0.15, 0.026, isLow() ? 5 : 8, isLow() ? 10 : 18, Math.PI), 'accent', {
      p: [0, 0.625, -0.01],
      r: [-Math.PI / 2 + 0.15, 0, 0],
      s: [1.2, 0.85, 1],
    });
    this.pair(p.torso, p.torso, cyl(0.036, 0.04, 0.016), 'gold', { p: [0.185, 0.575, 0.1], r: [Math.PI / 2 - 0.3, 0, -0.5] });
    this.pair(p.torso, p.torso, badge(starShape(6, 0.022, 0.012), 0.003, 0.002), 'accent', { p: [0.19, 0.58, 0.108], r: [-0.3, 0.5, 0] });

    // hair: swept quiff
    this.part(p.neck, sphere(0.07, 1.5, 0.7, 1.25), 'hair', { p: [0.02, 0.245, 0.085], r: [-0.5, 0, -0.15] });
    // eyes (+ additive heat-vision glow, hidden until used)
    this.pair(p.head, p.head, sphere(0.02), 'eye', { p: [0.048, 0.015, 0.122] });
    this.pair(p.head, p.head, sphere(0.045), 'eyeGlow', { p: [0.048, 0.015, 0.122], shadow: false });

    this.finalize();
    this.glowMesh = this.skins.find((m) => m.material === this.glowMat) ?? null;
    if (this.glowMesh) {
      this.glowMesh.visible = false;
      this.glowMesh.renderOrder = 3;
    }
    this.eyes = this.skins.filter((m) => m.material === this.eyeMat);

    // ---- cape (dynamic ribbon mesh in torso space)
    const ROWS = isLow() ? 7 : isHigh() ? 10 : 8;
    const COLS = isLow() ? 4 : isHigh() ? 6 : 5;
    this.capeSpec = { rows: ROWS, cols: COLS, topW: 0.42, botW: 0.68, len: 0.95, anchorY: 0.6, anchorZ: -0.16, wrap: 0.07, bodyX: 0.25, bodyZ: 0.152 };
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
    const tex = track(makeCapeTexture());
    const capeMat = track(pbr({ map: tex, side: THREE.DoubleSide, roughness: 0.68, metalness: 0.0, sheen: 0.8, sheenColor: 0xfff2d0 }));
    this.cape = new THREE.Mesh(capeGeo, capeMat);
    this.cape.castShadow = true;
    this.cape.frustumCulled = false;
    p.torso.add(this.cape);
    this.capeDriven = false;
    this.capeAng = new Float32Array(ROWS).fill(0.1);
    this.capeAngV = new Float32Array(ROWS);
    this._updateCape(0, 0.1, 0);
  }

  /** Fallback cape (used only if HeroMotion isn't driving it): per-row damped angle springs in the torso plane. */
  _updateCape(dt, target, flutter) {
    const S = this.capeSpec;
    const ROWS = S.rows,
      COLS = S.cols;
    const ang = this.capeAng,
      vel = this.capeAngV;
    for (let r = 0; r < ROWS; r++) {
      const goal = r === 0 ? target : ang[r - 1] + (target - ang[r - 1]) * 0.35;
      const k = 90 - r * 5;
      const c = 11 - r * 0.5;
      if (dt > 0) {
        vel[r] += ((goal - ang[r]) * k - vel[r] * c) * dt;
        ang[r] += vel[r] * dt;
      }
      ang[r] = THREE.MathUtils.clamp(ang[r], 0.04, 1.62);
    }
    const pos = this.cape.geometry.attributes.position.array;
    const seg = S.len / ROWS;
    let y = S.anchorY,
      z = S.anchorZ;
    const t = this.time;
    for (let r = 0; r <= ROWS; r++) {
      if (r > 0) {
        const a = ang[r - 1] + Math.sin(t * 11 - r * 0.9) * flutter * (r / ROWS) * 0.35;
        y -= Math.cos(a) * seg;
        z -= Math.sin(a) * seg;
      }
      const v = r / ROWS;
      const w = S.topW + (S.botW - S.topW) * v;
      for (let c = 0; c <= COLS; c++) {
        const i = (r * (COLS + 1) + c) * 3;
        const u = c / COLS - 0.5;
        pos[i] = u * w;
        pos[i + 1] = y;
        pos[i + 2] = z + S.wrap * 4 * u * u * (1 - v) + Math.sin(t * 13 + c * 1.7 + r * 0.8) * flutter * v * 0.07;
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
    if (this.glowMesh) this.glowMesh.visible = this.eyeGlow > 0.01;

    if (this.capeDriven) return;
    // fallback cape: target angle from relative wind (velocity) in torso space
    let target = 0.12,
      flutter = 0.15;
    const h = this.hero;
    if (h) {
      const v = h.velocity;
      const sp = v.length();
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
      target = Math.atan2(-_d.z, -_d.y);
      if (!Number.isFinite(target)) target = 0.12;
      flutter = Math.min(0.15 + sp / 25, 1.6);
    }
    this._updateCape(Math.min(dt, 1 / 30), THREE.MathUtils.clamp(target, 0.06, 1.55), flutter);
  }

  dispose() {
    for (const d of this.disposables) d.dispose?.();
    for (const m of Object.values(this.materials)) m.dispose?.();
    this.disposeSkins();
  }
}

/** White cape cloth: soft vertical fold shading, woven grain, gold hem + side trim with a stepped border, small back sunburst. */
function makeCapeTexture() {
  const W = isHigh() ? 128 : 64,
    H = W * 2;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const cx = cv.getContext('2d');
  cx.fillStyle = '#eef1f7';
  cx.fillRect(0, 0, W, H);
  // fold shading
  for (let x = 0; x < W; x++) {
    const f = 0.5 + 0.5 * Math.sin((x / W) * Math.PI * 6);
    cx.fillStyle = `rgba(150,160,190,${0.1 * f})`;
    cx.fillRect(x, 0, 1, H);
  }
  // grain
  cx.fillStyle = 'rgba(170,175,200,0.08)';
  for (let y = 0; y < H; y += 2) cx.fillRect(0, y, W, 1);
  const u = W / 64;
  // gold trim: hem band + side bands + inner stepped line
  cx.fillStyle = '#e3a92a';
  cx.fillRect(0, H - 12 * u, W, 12 * u);
  cx.fillRect(0, 0, 4 * u, H);
  cx.fillRect(W - 4 * u, 0, 4 * u, H);
  cx.fillStyle = '#c98f1c';
  cx.fillRect(0, H - 17 * u, W, 2 * u);
  for (let x = 0; x < W; x += 8 * u) cx.fillRect(x, H - 15 * u, 4 * u, 2 * u);
  // small sunburst near the collar
  cx.save();
  cx.translate(W / 2, 22 * u);
  cx.fillStyle = 'rgba(227,169,42,0.85)';
  cx.beginPath();
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const r = (i % 2 === 0 ? 10 : 6) * u;
    if (i === 0) cx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else cx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  cx.closePath();
  cx.fill();
  cx.restore();
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

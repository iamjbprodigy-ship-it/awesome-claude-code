import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Procedural humanoid (~1.8m tall, feet at y=0 of the group), front = local +Z.
 *
 *   const model = new HeroModel({ suit, accent, skin, hair, emissive, metal })
 *   model.group               -> add to scene
 *   model.parts               -> { root, hips, torso, chest, neck, head, armL, armR, foreL, foreR, legL, legR, shinL, shinR }
 *                                (all Object3D pivots; root is owned by HeroMotion for lean / squash)
 *   model.animate(dt, state)  -> state: { speed, grounded, flying, flySpeed, verticalSpeed }
 *   model.pose = 'fly'|'punch'|'smash'|'charge'|null   (override pose for one frame; powers set it)
 *
 * Rendering: static parts are queued with part(bone, geometry, slot, transform) and finalize() merges them per
 * material slot into ONE rigidly-skinned SkinnedMesh whose bones are the rig pivots, so a detailed hero is a
 * handful of draw calls while every pivot animates exactly as before. Children added to pivots afterwards
 * (accessories, markers, flames) still work as normal meshes. model.group.clone(true) re-binds the cloned skins
 * to the cloned pivots (afterimage effects clone the hero).
 */
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const TAU = Math.PI * 2;

/** Group whose clone(true) re-targets SkinnedMesh skeletons at the cloned pivots (not the source's). */
export class RigGroup extends THREE.Group {
  copy(source, recursive = true) {
    super.copy(source, recursive);
    if (recursive) rebindClone(source, this);
    return this;
  }
}
function rebindClone(src, dst) {
  const a = [],
    b = [];
  src.traverse((o) => a.push(o));
  dst.traverse((o) => b.push(o));
  if (a.length !== b.length) return;
  const map = new Map();
  for (let i = 0; i < a.length; i++) map.set(a[i], b[i]);
  const skels = new Map();
  for (let i = 0; i < b.length; i++) {
    const d = b[i];
    if (!d.isSkinnedMesh || !a[i].skeleton) continue;
    const ss = a[i].skeleton;
    let sk = skels.get(ss);
    if (!sk) {
      sk = new THREE.Skeleton(
        ss.bones.map((x) => map.get(x) ?? x),
        ss.boneInverses.map((x) => x.clone()),
      );
      skels.set(ss, sk);
    }
    d.bind(sk, d.bindMatrix.clone());
  }
}

// ------------------------------------------------------------------ shape helpers (shared by hero models)

/** Render quality used while building models ('low'|'medium'|'high'); HeroMotion keeps it in sync with game.quality. */
export const modelQuality = { value: 'high' };
export const isHigh = () => modelQuality.value === 'high';
export const isLow = () => modelQuality.value === 'low';

/** Bevelled box. r = edge radius. */
export function rbox(w, h, d, r = 0.02) {
  const seg = isHigh() && r >= 0.03 ? 2 : 1; // small bevels read fine as a single chamfer
  return new RoundedBoxGeometry(w, h, d, seg, Math.max(1e-4, Math.min(r, w / 2 - 1e-4, h / 2 - 1e-4, d / 2 - 1e-4)));
}
/** Lathe from [[radius, y], ...] (bottom to top). sz squashes depth (z) for elliptical sections. */
export function lathe(pts, sz = 1, seg = 0) {
  const rMax = pts.reduce((m, q) => Math.max(m, q[0]), 0);
  const s = seg || (isLow() ? 8 : rMax < 0.08 ? 10 : isHigh() ? 14 : 11);
  const g = new THREE.LatheGeometry(
    pts.map(([r, y]) => new THREE.Vector2(Math.max(r, 0), y)),
    s,
  );
  if (sz !== 1) g.scale(1, 1, sz);
  return g;
}
/** Rounded, tapered limb hanging from y=0 down to y=-len. r0 top radius, r1 bottom radius, bulge = extra radius around bulgeAt (0 bottom .. 1 top). */
export function limb(len, r0, r1, bulge = 0, sz = 1, bulgeAt = 0.5) {
  const pts = [];
  const cap = isLow() ? 2 : 4;
  for (let i = 0; i <= cap; i++) {
    const a = -Math.PI / 2 + (i / cap) * (Math.PI / 2);
    pts.push([r1 * Math.cos(a), -len + r1 + r1 * Math.sin(a)]);
  }
  const mid = isLow() ? 2 : 4;
  for (let i = 1; i < mid; i++) {
    const t = i / mid;
    const y = -len + r1 + (len - r1 - r0) * t;
    const b = bulge * Math.exp(-((t - bulgeAt) ** 2) / 0.06);
    pts.push([r1 + (r0 - r1) * t + b, y]);
  }
  for (let i = 0; i <= cap; i++) {
    const a = (i / cap) * (Math.PI / 2);
    pts.push([r0 * Math.cos(a), -r0 + r0 * Math.sin(a)]);
  }
  return lathe(pts, sz);
}
export function sphere(r, sx = 1, sy = 1, sz = 1, phiLen = TAU, thetaStart = 0, thetaLen = Math.PI) {
  // tessellation scales with on-screen size: rivets/eyes stay cheap
  const big = r * Math.max(sx, sy, sz);
  const w = big < 0.035 ? 6 : big < 0.08 ? (isLow() ? 6 : 10) : isLow() ? 8 : isHigh() ? 16 : 12;
  const g = new THREE.SphereGeometry(r, w, Math.max(4, (w * 3) >> 2), 0, phiLen, thetaStart, thetaLen);
  if (sx !== 1 || sy !== 1 || sz !== 1) g.scale(sx, sy, sz);
  return g;
}
export function cyl(rt, rb, h, seg = 0, open = false) {
  return new THREE.CylinderGeometry(rt, rb, h, seg || (isLow() ? 8 : 12), 1, open);
}
/** Thin rounded band hugging an elliptical body section (belts, cuffs, collars), centred on y=0. */
export function band(r, h, sz = 1, thick = 0.012) {
  return lathe(
    [
      [r - thick * 0.3, -h / 2],
      [r + thick, -h / 2 + thick * 0.6],
      [r + thick, h / 2 - thick * 0.6],
      [r - thick * 0.3, h / 2],
    ],
    sz,
  );
}
/** Extruded, bevelled 2D shape facing +Z (emblems, badges). */
export function badge(shape, depth = 0.015, bevel = 0.006) {
  return new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: isLow() ? 1 : 2,
    curveSegments: isLow() ? 4 : 8,
  });
}
/** Star / sunburst outline. */
export function starShape(points, rOut, rIn, rot = Math.PI / 2) {
  const s = new THREE.Shape();
  for (let i = 0; i <= points * 2; i++) {
    const a = (i / (points * 2)) * TAU + rot;
    const r = i % 2 === 0 ? rOut : rIn;
    if (i === 0) s.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else s.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  return s;
}
export function polyShape(pts) {
  const s = new THREE.Shape();
  pts.forEach(([x, y], i) => (i ? s.lineTo(x, y) : s.moveTo(x, y)));
  s.closePath();
  return s;
}

/**
 * Suit/armour material: MeshPhysicalMaterial (clearcoat / sheen) on high quality, MeshStandardMaterial otherwise.
 * opts: standard material params + { clearcoat, clearcoatRoughness, sheen, sheenColor }
 */
export function pbr(opts = {}) {
  const { clearcoat = 0, clearcoatRoughness = 0.25, sheen = 0, sheenColor, ...base } = opts;
  if (isHigh() && (clearcoat > 0 || sheen > 0)) {
    const m = new THREE.MeshPhysicalMaterial({ ...base, clearcoat, clearcoatRoughness });
    if (sheen > 0) {
      m.sheen = sheen;
      m.sheenRoughness = 0.55;
      m.sheenColor = new THREE.Color(sheenColor ?? 0xffffff);
    }
    return m;
  }
  return new THREE.MeshStandardMaterial(base);
}

function prepGeo(g) {
  for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
  g.morphAttributes = {};
  g.clearGroups();
  return g;
}

const _defaultCache = new Map(); // 'npc' -> [{ slot, geometry, shadow }] shared by every plain HeroModel (NPC thugs)

export class HeroModel {
  constructor(palette = {}, opts = {}) {
    const suit = new THREE.MeshStandardMaterial({ color: palette.suit ?? 0x2244aa, roughness: 0.55, metalness: palette.metal ?? 0.1 });
    const accent = new THREE.MeshStandardMaterial({ color: palette.accent ?? 0xcc2222, roughness: 0.42, metalness: palette.metal ?? 0.1 });
    const skin = new THREE.MeshStandardMaterial({ color: palette.skin ?? 0xd8a27c, roughness: 0.7 });
    const hair = new THREE.MeshStandardMaterial({ color: palette.hair ?? palette.suit ?? 0x2244aa, roughness: 0.8 });
    this.materials = { suit, accent, skin, hair };
    if (palette.emissive) {
      this.materials.glow = new THREE.MeshStandardMaterial({ color: palette.emissive, emissive: palette.emissive, emissiveIntensity: 2 });
    }

    const g = new RigGroup();
    const pivot = (parent, x, y, z) => {
      const o = new THREE.Object3D();
      o.position.set(x, y, z);
      parent.add(o);
      return o;
    };
    const root = pivot(g, 0, 0, 0);
    const hips = pivot(root, 0, 0.95, 0);
    const torso = pivot(hips, 0, 0.05, 0);
    const chest = pivot(torso, 0, 0.32, 0);
    const neck = pivot(torso, 0, 0.68, 0);
    const head = pivot(neck, 0, 0.12, 0);
    head.scale.set(1, 1.15, 1.05);
    const armL = pivot(torso, -0.33, 0.58, 0);
    const armR = pivot(torso, 0.33, 0.58, 0);
    const foreL = pivot(armL, 0, -0.34, 0);
    const foreR = pivot(armR, 0, -0.34, 0);
    const legL = pivot(hips, -0.13, -0.02, 0);
    const legR = pivot(hips, 0.13, -0.02, 0);
    const shinL = pivot(legL, 0, -0.45, 0);
    const shinR = pivot(legR, 0, -0.45, 0);

    this.group = g;
    this.parts = { root, hips, torso, chest, neck, head, armL, armR, foreL, foreR, legL, legR, shinL, shinR };
    this.phase = 0;
    this.pose = null;
    /** gait tuning: stride = cycle-length multiplier, legLen = hip-to-sole in model units */
    this.gait = { stride: 1, legLen: 0.93 };
    /** secondary-motion tuning read by HeroMotion */
    this.motionProfile = { lean: 1, bank: 1, squash: 1, limbLag: 1, bob: 1, twist: 1 };
    this._queue = [];
    // fixed bone order (cached NPC bodies rely on it); extra pivots are appended by finalize()
    this.bones = [hips, torso, chest, neck, head, armL, armR, foreL, foreR, legL, legR, shinL, shinR];
    this.skins = [];

    const plain = new.target === HeroModel; // NPC thugs / fallback: many on screen -> always the cheap tessellation
    if (opts.body !== false) {
      if (plain && _defaultCache.has('npc')) this._fromCache = _defaultCache.get('npc');
      else {
        const q = modelQuality.value;
        if (plain) modelQuality.value = 'low';
        this.buildBody(opts.body ?? {});
        modelQuality.value = q;
      }
    }
    if (plain) this.finalize(true);
  }

  /**
   * Queue a static part on a pivot. slot = key in this.materials (or a Material instance).
   * t: { p:[x,y,z], r:[x,y,z], s:number|[x,y,z], shadow:boolean }
   */
  part(bone, geo, slot, t = {}) {
    _e.set(t.r?.[0] ?? 0, t.r?.[1] ?? 0, t.r?.[2] ?? 0);
    _q.setFromEuler(_e);
    _v.set(t.p?.[0] ?? 0, t.p?.[1] ?? 0, t.p?.[2] ?? 0);
    if (Array.isArray(t.s)) _s.set(t.s[0], t.s[1], t.s[2]);
    else _s.setScalar(t.s ?? 1);
    this._queue.push({ bone, geo, slot, local: new THREE.Matrix4().compose(_v, _q, _s), shadow: t.shadow ?? true });
    return this;
  }
  /** Mirrored pair: given for the right side (+x); the left copy gets x, rot.y and rot.z negated. */
  pair(boneL, boneR, geo, slot, t = {}) {
    const p = t.p ?? [0, 0, 0],
      r = t.r ?? [0, 0, 0];
    this.part(boneL, geo, slot, { ...t, p: [-p[0], p[1], p[2]], r: [r[0], -r[1], -r[2]] });
    this.part(boneR, geo, slot, { ...t, p, r });
    return this;
  }

  /** The shared athletic bodysuit. cfg: slot overrides { torso, pelvis, upper, fore, hand, thigh, shin, foot, head, hair, neck } + flags. */
  buildBody(cfg = {}) {
    const p = this.parts;
    const S = {
      torso: 'suit',
      pelvis: 'suit',
      upper: 'suit',
      fore: 'accent',
      hand: 'skin',
      thigh: 'suit',
      shin: 'accent',
      foot: 'accent',
      head: 'skin',
      hair: 'hair',
      neck: 'skin',
      ...cfg,
    };
    const k = cfg.bulk ?? 1;
    // pelvis + abdomen/chest as elliptical lathes (V-taper)
    this.part(
      p.hips,
      lathe(
        [
          [0.0, -0.17],
          [0.09, -0.16],
          [0.145, -0.11],
          [0.168, -0.03],
          [0.162, 0.06],
          [0.15, 0.1],
        ],
        0.72,
      ),
      S.pelvis,
    );
    this.part(
      p.torso,
      lathe(
        [
          [0.148, -0.04],
          [0.152, 0.08],
          [0.17 * k, 0.2],
          [0.215 * k, 0.34],
          [0.236 * k, 0.45],
          [0.232 * k, 0.53],
          [0.2 * k, 0.6],
          [0.12, 0.655],
          [0.055, 0.68],
        ],
        0.64,
      ),
      S.torso,
    );
    if (!cfg.noPecs) this.pair(p.chest, p.chest, sphere(0.1, 1.15, 0.62, 0.45), S.torso, { p: [0.095, 0.12, 0.1], r: [0, 0.2, 0] });
    this.part(p.torso, sphere(0.12, 1.9, 0.6, 0.9), S.torso, { p: [0, 0.6, -0.02] }); // traps
    this.part(p.neck, cyl(0.056, 0.068, 0.14), S.neck, { p: [0, 0.03, 0] });
    if (!cfg.noHead) {
      this.part(p.head, sphere(0.14), S.head);
      this.part(p.head, rbox(0.17, 0.09, 0.15, 0.04), S.jaw ?? S.head, { p: [0, -0.075, 0.03] }); // jaw
      this.part(p.head, rbox(0.03, 0.05, 0.04, 0.012), S.head, { p: [0, 0.0, 0.135], r: [-0.25, 0, 0] }); // nose
      this.pair(p.head, p.head, sphere(0.028, 0.5, 1, 0.8), S.head, { p: [0.138, 0.0, 0.0] }); // ears
      if (S.hair) this.part(p.neck, sphere(0.147, 1.02, 1.1, 1.08, TAU, 0, Math.PI * 0.55), S.hair, { p: [0, 0.14, -0.012] });
    }
    this.pair(p.armL, p.armR, sphere(0.088 * k), S.upper, { p: [0.0, -0.01, 0] }); // deltoid
    this.pair(p.armL, p.armR, limb(0.36, 0.072 * k, 0.056, 0.01 * k, 1, 0.4), S.upper);
    this.pair(p.foreL, p.foreR, limb(0.3, 0.06, 0.044, 0.008, 1, 0.3), S.fore);
    if (S.hand) this.pair(p.foreL, p.foreR, rbox(0.085, 0.1, 0.08, 0.03), S.hand, { p: [0.0, -0.33, 0.004] });
    this.pair(p.legL, p.legR, limb(0.5, 0.098 * k, 0.068, 0.012, 1, 0.35), S.thigh);
    this.pair(p.shinL, p.shinR, sphere(0.068), S.shin); // knee
    this.pair(p.shinL, p.shinR, limb(0.42, 0.07, 0.05, 0.012, 1, 0.3), S.shin);
    if (S.foot) this.pair(p.shinL, p.shinR, rbox(0.11, 0.085, 0.25, 0.035), S.foot, { p: [0, -0.44, 0.045] });
    return this;
  }

  /** Merge every queued part into one rigid-skinned mesh per material slot. Call once at the end of the constructor. */
  finalize(cacheDefault = false) {
    const g = this.group;
    g.updateMatrixWorld(true);
    let built = this._fromCache;
    if (!built) {
      const buckets = new Map();
      const srcGeos = new Set();
      for (const q of this._queue) {
        srcGeos.add(q.geo);
        let bi = this.bones.indexOf(q.bone);
        if (bi < 0) bi = this.bones.push(q.bone) - 1;
        const geo = prepGeo(q.geo.clone());
        _m.multiplyMatrices(q.bone.matrixWorld, q.local);
        geo.applyMatrix4(_m);
        const n = geo.attributes.position.count;
        const si = new Uint16Array(n * 4);
        const sw = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) {
          si[i * 4] = bi;
          sw[i * 4] = 1;
        }
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
        geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
        const key = (q.slot?.isMaterial ? q.slot.uuid : q.slot) + (q.shadow ? '' : '|ns');
        let b = buckets.get(key);
        if (!b) buckets.set(key, (b = { slot: q.slot, shadow: q.shadow, geos: [] }));
        b.geos.push(geo);
      }
      built = [];
      for (const b of buckets.values()) {
        let list = b.geos;
        if (list.some((x) => !x.index) && list.some((x) => x.index)) list = list.map((x) => (x.index ? x.toNonIndexed() : x));
        const merged = mergeGeometries(list, false);
        for (const x of b.geos) x.dispose();
        if (!merged) continue;
        built.push({ slot: b.slot, geometry: merged, shadow: b.shadow });
      }
      for (const s of srcGeos) s.dispose();
      if (cacheDefault) _defaultCache.set('npc', built);
    }
    this._queue.length = 0;
    this._fromCache = null;
    if (!built.length) return;
    const skeleton = new THREE.Skeleton(this.bones.slice());
    this.skeleton = skeleton;
    for (const b of built) {
      const mat = b.slot?.isMaterial ? b.slot : this.materials[b.slot];
      if (!mat) continue;
      const mesh = new THREE.SkinnedMesh(b.geometry, mat);
      mesh.name = 'skin:' + (b.slot?.isMaterial ? b.slot.name || 'mat' : b.slot);
      mesh.castShadow = b.shadow && !mat.transparent;
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 1, 0), 2.1);
      g.add(mesh);
      mesh.bind(skeleton, new THREE.Matrix4());
      this.skins.push(mesh);
    }
  }

  animate(dt, s) {
    const p = this.parts;
    const lerp = (o, prop, v, k = 12) => {
      o.rotation[prop] += (v - o.rotation[prop]) * (1 - Math.exp(-dt * k));
    };
    if (this.skin && !s.flying && this.pose !== 'fly') {
      // skinned heroes: library clips do the walking and jumping, the rig only settles back to neutral
      for (const k of ['hips', 'neck', 'armL', 'armR', 'foreL', 'foreR', 'legL', 'legR', 'shinL', 'shinR']) {
        for (const a of ['x', 'y', 'z']) lerp(p[k], a, 0, 18);
      }
    } else if (this.skin) {
      this._flyPose(dt, s, lerp);
    } else if (s.flying || this.pose === 'fly') {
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
      // distance-driven gait: one cycle (two steps) covers D metres, and the swing amplitude is chosen so the
      // planted foot travels backwards at ground speed (2·L·sin(A) ≈ D/2) -> feet don't skate
      const sp = s.speed ?? 0;
      const sc = this.group.scale.x || 1;
      const L = this.gait.legLen * sc;
      const D = THREE.MathUtils.clamp(1.0 + sp * 0.36, 1.0, 4.2) * sc * this.gait.stride;
      if (sp > 0.05) this.phase += ((sp * dt) / D) * TAU;
      const on = Math.min(sp / 1.2, 1);
      const A = Math.asin(Math.min(D / (4 * L), 0.86)) * on;
      const k = Math.min(sp / 6, 1.4);
      const sw = Math.sin(this.phase) * A;
      const knee = (0.35 + 0.9 * Math.min(k, 1.2)) * on;
      lerp(p.hips, 'x', Math.min(sp / 40, 0.5), 20);
      lerp(p.neck, 'x', -Math.min(sp / 40, 0.4), 20);
      lerp(p.legL, 'x', sw, 30);
      lerp(p.legR, 'x', -sw, 30);
      // knee folds while the leg swings forward, nearly straight while planted
      lerp(p.shinL, 'x', Math.max(0, -Math.cos(this.phase)) * knee + 0.04, 30);
      lerp(p.shinR, 'x', Math.max(0, Math.cos(this.phase)) * knee + 0.04, 30);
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

  /** Flight for skinned heroes: hover, climb, cruise (one fist forward) and boost (both fists forward). */
  _flyPose(dt, s, lerp) {
    const p = this.parts;
    const h = s.speed ?? 0;
    const vy = s.verticalSpeed ?? 0;
    const fast = THREE.MathUtils.smoothstep(h, 3, 28);
    const boost = THREE.MathUtils.smoothstep(h, 60, 100);
    const climb = THREE.MathUtils.smoothstep(vy, 6, 20) * (1 - fast);
    const drop = THREE.MathUtils.smoothstep(-vy, 6, 20) * (1 - fast);
    this.phase += dt;
    const b = Math.sin(this.phase * 2.2);
    const mix = (hover, cruise) => hover + (cruise - hover) * fast;
    // body pitches into the flight direction and follows the climb angle
    const pitch = fast * THREE.MathUtils.clamp(1.42 - Math.atan2(vy, Math.max(h, 1)), 0.5, 2.0);
    lerp(p.hips, 'x', pitch, 7);
    lerp(p.hips, 'z', 0, 7);
    lerp(p.neck, 'x', -Math.min(pitch, 1.5) * 0.72 - climb * 0.3, 8);
    lerp(p.armR, 'x', mix(0.12, -2.95) * (1 - climb) - 2.95 * climb, 9);
    lerp(p.armR, 'z', mix(0.3 + b * 0.04, 0.06) - drop * -0.5 - climb * 0.2, 9);
    lerp(p.foreR, 'x', mix(-0.35, 0) * (1 - climb), 9);
    lerp(p.armL, 'x', mix(0.12, 0.2 + (-2.95 - 0.2) * boost) + climb * 0.15, 9);
    lerp(p.armL, 'z', mix(-0.3 - b * 0.04, -0.14 + 0.08 * boost) - drop * 0.5, 9);
    lerp(p.foreL, 'x', mix(-0.35, -0.12 * (1 - boost)), 9);
    // one knee up while hovering, legs together and trailing at speed
    lerp(p.legL, 'x', mix(-0.42 - b * 0.05, 0.04), 8);
    lerp(p.shinL, 'x', mix(0.85 + b * 0.08, 0.1), 8);
    lerp(p.legR, 'x', mix(0.06, -0.03 + b * 0.02), 8);
    lerp(p.shinR, 'x', mix(0.22 - b * 0.05, 0.22), 8);
    lerp(p.legL, 'z', mix(-0.05, 0), 8);
    lerp(p.legR, 'z', mix(0.05, 0), 8);
  }

  /** Free the merged skin geometries + bone texture (the shared NPC body cache is kept). */
  disposeSkins() {
    const cached = new Set();
    for (const list of _defaultCache.values()) for (const b of list) cached.add(b.geometry);
    for (const m of this.skins) if (!cached.has(m.geometry)) m.geometry.dispose();
    this.skeleton?.dispose?.();
  }
}

import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { loadGLTF } from '../core/Assets.js';

/**
 * Real skinned characters (public/assets/heroes, baked from CC0 Quaternius models) on top of the game's rig.
 *
 *   skinHero(model, id)   id: 'paragon'|'volt'|'titan'|'vanguard'|'thug'
 *
 * The procedural HeroModel stays the *control rig*: powers, HeroMotion and the subclasses keep rotating
 * model.parts.* and setting model.pose / titanPose / vg exactly as before. Once the GLB is in, the procedural
 * meshes are removed and every frame the skeleton is solved as
 *
 *     bone world = rig rotation (model.parts) * blend(neutral stance, animation clip, clipWeight)
 *
 * so library clips (idle / walk / jog / sprint / jump / land / punch / hook / throw) drive the body whenever no
 * power pose owns that region, and procedural poses (flight, beams, slams ...) take over where one does.
 * If loading fails nothing changes and the procedural model keeps working.
 */
const V = THREE.Vector3;
const Q = THREE.Quaternion;
const DOWN = new V(0, -1, 0);
const X = new V(1, 0, 0);
const Z = new V(0, 0, 1);
const clamp = THREE.MathUtils.clamp;
const smooth = THREE.MathUtils.smoothstep;
const IDS = ['paragon', 'volt', 'titan', 'vanguard', 'thug'];

/** metres covered per clip cycle (root-motion versions of the clips) and the phase where the left foot leads */
const GAIT = {
  Walk_Loop: { stride: 1.3, phase: 0.0 },
  Jog_Fwd_Loop: { stride: 5.0, phase: 0.97 },
  Sprint_Loop: { stride: 5.5, phase: 0.85 },
};
/** one-shot actions: from/to are clip seconds, dur is how long that takes in game, full = legs too when standing */
const ACTIONS = {
  jab: { clip: 'Punch_Jab', from: 0.08, to: 0.6, dur: 0.34 },
  cross: { clip: 'Punch_Cross', from: 0.16, to: 0.7, dur: 0.36 },
  hook: { clip: 'Melee_Hook', from: 0.04, to: 0.46, dur: 0.38 },
  throw: { clip: 'OverhandThrow', from: 0.12, to: 0.9, dur: 0.5 },
  cast: { clip: 'Spell_Simple_Shoot', from: 0.0, to: 0.5, dur: 0.45 },
};
/** per-hero stance tweaks: arm / leg spread (rad) so bulky bodies don't intersect in library clips */
const STANCE = { titan: { arm: 0.2, leg: 0.05, stride: 1.12 }, volt: { arm: 0.03, leg: 0, stride: 0.95 }, vanguard: { arm: 0.07, leg: 0.02, stride: 1 } };

// ------------------------------------------------------------------ asset cache
const ready = new Map();
const pending = new Map();
function load(id) {
  if (!pending.has(id)) {
    pending.set(
      id,
      loadGLTF(`heroes/${id}.glb`).then((g) => {
        if (g) ready.set(id, g);
        return g;
      }),
    );
  }
  return pending.get(id);
}
let clips = null;
function loadClips() {
  return load('anims').then((g) => {
    if (g && !clips) clips = new Map(g.animations.map((a) => [a.name, a]));
    return clips;
  });
}
/** Start fetching everything early so the hero is skinned the moment it spawns. */
export function preloadHeroes() {
  loadClips();
  for (const id of IDS) load(id);
}
if (typeof window !== 'undefined') preloadHeroes();

export function skinHero(model, id) {
  if (!model || model.skin || !IDS.includes(id)) return;
  const attach = () => {
    if (model.skin || model.skinCancelled || !ready.get(id) || !clips) return false;
    try {
      model.skin = new HeroSkin(model, id, ready.get(id));
    } catch (err) {
      console.warn('hero skin failed: ' + id, err);
    }
    return true;
  };
  if (attach()) return;
  Promise.all([loadClips(), load(id)]).then(() => {
    if (attach()) model.onSkinned?.();
  });
}

// ------------------------------------------------------------------ pose buffers
class Pose {
  constructor(n) {
    this.q = Array.from({ length: n }, () => new Q());
    this.p = new V(); // pelvis translation (bone local)
  }
  copy(o) {
    for (let i = 0; i < this.q.length; i++) this.q[i].copy(o.q[i]);
    this.p.copy(o.p);
    return this;
  }
  /** blend towards o by k; mask(i) optionally scales k per bone */
  blend(o, k, mask = null) {
    if (k <= 0) return this;
    for (let i = 0; i < this.q.length; i++) {
      const w = mask ? k * mask[i] : k;
      if (w > 0) this.q[i].slerp(o.q[i], Math.min(w, 1));
    }
    this.p.lerp(o.p, Math.min(mask ? k * mask.pelvis : k, 1));
    return this;
  }
}

const _q = new Q();
const _q2 = new Q();
const _q3 = new Q();
const _v = new V();

export class HeroSkin {
  constructor(model, id, gltf) {
    this.model = model;
    this.id = id;
    this.stance = STANCE[id] ?? { arm: 0.03, leg: 0, stride: 1 };
    const scene = cloneSkinned(gltf.scene);
    this.scene = scene;
    scene.updateMatrixWorld(true);

    // ---- bones (parents first) with bind data in model space
    const bones = [];
    scene.traverse((o) => o.isBone && bones.push(o));
    this.bones = bones;
    const index = new Map(bones.map((b, i) => [b, i]));
    this.byName = new Map(bones.map((b, i) => [b.name, i]));
    const n = bones.length;
    this.parent = bones.map((b) => index.get(b.parent) ?? -1);
    this.restLocal = bones.map((b) => b.quaternion.clone());
    this.restWorld = bones.map((b) => b.getWorldQuaternion(new Q()));
    this.restPos = bones.map((b) => b.getWorldPosition(new V()));
    this.pelvis = this.byName.get('pelvis');
    this.pelvisRest = bones[this.pelvis].position.clone();
    const pp = bones[this.pelvis].parent;
    this.pelvisParentQ = pp.getWorldQuaternion(new Q());
    this.pelvisParentInv = pp.matrixWorld.clone().invert();

    // ---- neutral "attention" stance: what an un-rotated rig pivot means (arms and legs straight down)
    this.att = this.restWorld.map((q) => q.clone());
    const attPos = this.restPos.map((p) => p.clone());
    const down = (root, child) => {
      const i = this.byName.get(root),
        j = this.byName.get(child);
      const dir = this.restPos[j].clone().sub(this.restPos[i]).normalize();
      return new Q().setFromUnitVectors(dir, DOWN);
    };
    const turn = new Array(n).fill(null);
    for (const s of ['l', 'r']) {
      turn[this.byName.get('upperarm_' + s)] = down('upperarm_' + s, 'lowerarm_' + s);
      turn[this.byName.get('lowerarm_' + s)] = down('lowerarm_' + s, 'hand_' + s);
      turn[this.byName.get('thigh_' + s)] = down('thigh_' + s, 'calf_' + s);
      turn[this.byName.get('calf_' + s)] = down('calf_' + s, 'foot_' + s);
    }
    const eff = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = this.parent[i];
      eff[i] = turn[i] ?? (p >= 0 ? eff[p] : null);
      if (eff[i]) this.att[i].premultiply(eff[i]);
      if (p >= 0 && eff[p]) attPos[i].copy(this.restPos[i]).sub(this.restPos[p]).applyQuaternion(eff[p]).add(attPos[p]);
      else if (p >= 0) attPos[i].copy(attPos[p]).add(_v.copy(this.restPos[i]).sub(this.restPos[p]));
    }
    this.attPos = attPos;

    // ---- which rig rotation and which clip-weight region every bone follows
    this.follow = new Array(n);
    this.region = new Array(n);
    this.finger = new Array(n).fill(false);
    for (let i = 0; i < n; i++) {
      const name = bones[i].name;
      const p = this.parent[i];
      const side = name.endsWith('_l') ? 'R' : 'L'; // rig "R" pivots sit at +X = the skeleton's left
      let f = null,
        r = null;
      if (name === 'pelvis') [f, r] = ['hips', 'legs'];
      else if (name === 'spine_01') [f, r] = ['spine1', 'torso'];
      else if (name === 'spine_02') [f, r] = ['spine2', 'torso'];
      else if (name === 'spine_03') [f, r] = ['torso', 'torso'];
      else if (name === 'neck_01') [f, r] = ['neckMid', 'torso'];
      else if (name === 'Head') [f, r] = ['neck', 'torso'];
      else if (name.startsWith('clavicle')) [f, r] = ['clav' + side, 'arm' + side];
      else if (name.startsWith('upperarm')) [f, r] = ['arm' + side, 'arm' + side];
      else if (name.startsWith('lowerarm')) [f, r] = ['fore' + side, 'arm' + side];
      else if (name.startsWith('thigh')) [f, r] = ['leg' + side, 'legs'];
      else if (name.startsWith('calf')) [f, r] = ['shin' + side, 'legs'];
      this.follow[i] = f ?? (p >= 0 ? this.follow[p] : null);
      this.region[i] = r ?? (p >= 0 ? this.region[p] : 'legs');
      this.finger[i] = /^(thumb|index|middle|ring|pinky)/.test(name);
    }
    this.upper = Float32Array.from(this.region, (r) => (r === 'legs' ? 0 : 1));
    this.upper.pelvis = 0;

    // ---- clip interpolants
    this.clips = new Map();
    for (const [name, clip] of clips) {
      const tracks = [];
      for (const t of clip.tracks) {
        const dot = t.name.lastIndexOf('.');
        const i = this.byName.get(t.name.slice(0, dot));
        if (i === undefined) continue;
        tracks.push({ i, pos: t.name.endsWith('position'), f: t.createInterpolant() });
      }
      this.clips.set(name, { tracks, duration: clip.duration });
    }

    this.poseA = new Pose(n);
    this.poseB = new Pose(n);
    this.poseC = new Pose(n);
    this.clipW = Array.from({ length: n }, () => new Q());
    this.world = Array.from({ length: n }, () => new Q());
    // relaxed / fist finger poses, taken from the library
    this.relaxed = this._sample('Idle_Loop', 0, new Pose(n));
    this.fist = this._sample('Punch_Cross', 0.33, new Pose(n));

    this.rig = {};
    for (const k of ['hips', 'spine1', 'spine2', 'torso', 'neckMid', 'neck', 'clavL', 'clavR', 'armL', 'armR', 'foreL', 'foreR', 'legL', 'legR', 'shinL', 'shinR']) this.rig[k] = new Q();

    // ---- state
    this.w = { torso: 1, armL: 1, armR: 1, legs: 1 };
    this.want = { torso: 1, armL: 1, armR: 1, legs: 1 };
    this.speed = 0;
    this.cycle = 0;
    this.time = Math.random() * 10;
    this.air = 0;
    this.airTime = 0;
    this.vy = 0;
    this.land = -1;
    this.action = null;
    this.lastPose = null;
    this.fistK = 0;
    this.foot = 0;
    this.hipsBase = model.parts.hips.position.y;

    this._install();
  }

  /** Free per-instance GPU data (geometry, textures and shared materials stay cached for the next spawn). */
  dispose() {
    for (const m of this.meshes) m.skeleton?.dispose();
    this.owned?.dispose();
  }

  // ---------------------------------------------------------------- set-up
  _install() {
    const model = this.model;
    const P = model.parts;

    // procedural skins go; accessories (cape, flames, gun) are re-homed below
    for (const m of model.skins) model.group.remove(m);
    P.root.add(this.scene);
    const meshes = [];
    this.scene.traverse((o) => o.isMesh && meshes.push(o));
    this.meshes = meshes;
    for (const m of meshes) {
      m.castShadow = !/eyes|hair|visor|core|glow|nozzle|eye$/.test(m.material.name);
      m.boundingSphere = new THREE.Sphere(new V(0, 1, 0), 2.4);
    }

    // ---- move the rig pivots onto the skeleton's joints
    const at = (name) => this.attPos[this.byName.get(name)];
    const hipsY = P.hips.position.y;
    const pelvis = at('pelvis');
    const torsoY = hipsY + 0.05;
    P.torso.position.set(0, 0.05, 0);
    P.neck.position.set(0, at('neck_01').y - torsoY, at('neck_01').z);
    const head = at('Head');
    P.head.position.set(0, head.y + 0.085 - at('neck_01').y, head.z - at('neck_01').z - 0.015);
    P.head.scale.set(1, 1, 1);
    for (const [side, s] of [
      ['R', 'l'],
      ['L', 'r'],
    ]) {
      const up = at('upperarm_' + s),
        lo = at('lowerarm_' + s),
        th = at('thigh_' + s),
        calf = at('calf_' + s);
      P['arm' + side].position.set(up.x, up.y - torsoY, up.z);
      P['fore' + side].position.set(0, -up.distanceTo(lo), 0);
      P['leg' + side].position.set(th.x, th.y - pelvis.y, th.z - pelvis.z);
      P['shin' + side].position.set(0, -th.distanceTo(calf), 0);
    }
    model.gait.legLen = at('thigh_l').y;

    // ---- sockets: a child of a bone that behaves like the rig pivot in the neutral stance
    this.socket = (boneName, pos) => {
      const i = this.byName.get(boneName);
      const bone = this.bones[i];
      const o = new THREE.Object3D();
      // world(neutral) = attPos + att * (rest^-1 applied local offset)
      const inv = _q.copy(this.att[i]).invert();
      o.quaternion.copy(inv);
      o.position.copy(pos).sub(this.attPos[i]).applyQuaternion(inv);
      bone.add(o);
      return o;
    };
    const pivotPos = (part) => {
      // neutral-stance world position of a rig pivot
      const v = new V();
      for (let o = part; o && o !== model.group; o = o.parent) v.add(o.position);
      return v;
    };
    const pivots = { hips: 'pelvis', torso: 'spine_03', neck: 'neck_01', head: 'Head', armR: 'upperarm_l', armL: 'upperarm_r', foreR: 'lowerarm_l', foreL: 'lowerarm_r', legR: 'thigh_l', legL: 'thigh_r', shinR: 'calf_l', shinL: 'calf_r' };
    const own = new Set(Object.values(P));
    this.sockets = {};
    for (const [part, bone] of Object.entries(pivots)) {
      const o = this.socket(bone, pivotPos(P[part]));
      this.sockets[part] = o;
      for (const child of [...P[part].children]) {
        if (own.has(child) || child.isSkinnedMesh) continue;
        o.add(child);
      }
      // anything reading a pivot's world transform (beam origins, grabbed objects) gets the animated joint
      P[part].updateWorldMatrix = function () {
        o.updateWorldMatrix(true, false);
        this.matrixWorld.copy(o.matrixWorld);
      };
    }
    model.capeAnchor = this.sockets.torso;

    this._bindMaterials();
    this._bindAnchors();

    // ---- hooks
    const animate = model.animate;
    const self = this;
    model.animate = function (dt, s) {
      self._before(s);
      const r = animate.call(this, dt, s);
      self._after(dt, s);
      return r;
    };
    const g = model.group;
    const update = g.updateMatrixWorld;
    g.updateMatrixWorld = function (force) {
      if (this.visible) self.solve();
      return update.call(this, force);
    };
    this.pre = {};
    this.solve();
  }

  _bindMaterials() {
    const model = this.model;
    const M = model.materials;
    const shared = {
      volt: { glow: M.glow },
      vanguard: { plate: M.plate, trim: M.trim, dark: M.dark, core: M.core, visor: M.visor, nozzle: M.nozzleGlow },
    }[this.id];
    for (const mesh of this.meshes) {
      const name = mesh.material.name;
      if (shared?.[name]) mesh.material = shared[name];
      else if (this.id === 'titan' && name === 'body') {
        mesh.material = this.owned = mesh.material.clone();
        model.skinMat = mesh.material;
        model.skinMat.emissive.set(0xffffff);
        model.skinMat.emissiveIntensity = 0.9;
      } else if (this.id === 'titan' && name === 'eye') mesh.material = model.eyeMat;
    }
  }

  _bindAnchors() {
    const model = this.model;
    const anchors = {};
    this.scene.traverse((o) => {
      if (o.name.startsWith('anchor_')) anchors[o.name.slice(7)] = o;
    });
    // turn each anchor into a socket aligned with the model axes
    for (const a of Object.values(anchors)) {
      const i = this.byName.get(a.parent.name);
      if (i !== undefined) a.quaternion.copy(this.att[i]).invert();
    }
    if (this.id === 'vanguard' && anchors.palmL) {
      model.palms = [anchors.palmL, anchors.palmR];
      model.boots = [anchors.bootL, anchors.bootR];
      model.chestEmitter = anchors.chest;
      model.pods.forEach((p, i) => (p.port = anchors['pod' + i]));
      const move = (list, names) =>
        list.forEach((f, i) => {
          anchors[names[i]].add(f.group);
          f.group.position.set(0, 0, 0);
        });
      move(model.flames.boots, ['bootL', 'bootR']);
      move(model.flames.palms, ['palmL', 'palmR']);
      move(model.flames.back, ['backL', 'backR']);
    }
    if (this.id === 'paragon' && anchors.eyeL) {
      // heat-vision glow: tiny emissive lenses + an additive halo, shown only while model.eyeGlow is up
      const lens = new THREE.SphereGeometry(0.0085, 8, 6);
      const halo = new THREE.SphereGeometry(0.024, 8, 6);
      const group = new THREE.Group();
      const eyes = [anchors.eyeL, anchors.eyeR].map((a) => {
        const g = new THREE.Group();
        g.add(new THREE.Mesh(lens, model.eyeMat), new THREE.Mesh(halo, model.glowMat));
        a.add(g);
        return g;
      });
      model.glowMesh = group;
      Object.defineProperty(group, 'visible', {
        get: () => eyes[0].visible,
        set: (v) => eyes.forEach((e) => (e.visible = v)),
      });
      group.visible = false;
      model.disposables.push(lens, halo);
      if (model.capeSpec) Object.assign(model.capeSpec, { anchorY: 0.5, anchorZ: -0.135, topW: 0.4, bodyX: 0.24, bodyZ: 0.15 });
    }
    if (this.id === 'thug') {
      model.gun?.position.set(0, -0.31, 0.02);
      model.visor?.position.set(0, 0.182, 0.138);
      model.visor?.scale.set(0.55, 0.45, 0.6);
    }
  }

  // ---------------------------------------------------------------- per frame: decide who owns what
  _before(s) {
    const m = this.model;
    this.pre.pose = m.pose;
    this.pre.titan = m.titanPose;
  }

  _play(name, o = {}) {
    const a = ACTIONS[name];
    if (!a) return;
    this.action = { ...a, name, t: 0, dur: a.dur * (o.slow ?? 1) };
  }

  _after(dt, s) {
    const m = this.model;
    const P = m.parts;
    if (!(dt > 0)) return;
    this.time += dt;
    const pose = this.pre.pose;
    const titan = m.titanPose ?? this.pre.titan;
    const want = this.want;
    want.torso = want.armL = want.armR = want.legs = 1;
    const own = (...keys) => keys.forEach((k) => (want[k] = 0));
    const all = () => own('torso', 'armL', 'armR', 'legs');
    const arms = () => own('armL', 'armR');
    let fist = 0;
    let trigger = null;

    const flying = s.flying || pose === 'fly';
    if (flying) {
      all();
      fist = s.flying && (s.flySpeed ?? 0) > 12 ? 1 : 0.35;
    }
    switch (pose) {
      case 'punchR':
        trigger = 'jab';
        break;
      case 'punchL':
        trigger = 'cross';
        break;
      case 'uppercut':
        trigger = 'hook';
        break;
      case 'beam':
      case 'breath':
        arms();
        fist = 1;
        break;
      case 'charge':
      case 'lift':
      case 'smash':
        arms();
        own('torso');
        fist = pose === 'lift' ? 0 : 1;
        break;
      case 'dive':
        all();
        fist = 1;
        break;
      case 'punch':
        own('armR');
        fist = 1;
        break;
    }
    if (m.titanPose !== undefined) {
      switch (titan) {
        case 'hookR':
          trigger = 'hook';
          break;
        case 'hookL':
          trigger = 'cross';
          break;
        case 'clubSwing':
          trigger = 'throw';
          break;
        case 'slamUp':
        case 'clapOpen':
        case 'clap':
        case 'club':
        case 'hold':
          arms();
          fist = titan === 'clap' ? 0 : 1;
          break;
        case 'slamDown':
        case 'roar':
          arms();
          own('torso');
          fist = 1;
          break;
        case 'charge':
          all();
          fist = 1;
          break;
      }
    }
    const vg = m.vg;
    if (vg) {
      if (vg.land > 0 && s.grounded) all();
      if (vg.beam > 0 || vg.shield) {
        arms();
        own('torso');
      }
      if (vg.fireL > 0) own('armL');
      if (vg.fireR > 0) own('armR');
      if (vg.charge > 0.02) fist = 1;
    }
    const volt = m.volt;
    if (volt) {
      if (volt.mode === 'wall') all();
      else if ((s.grounded || volt.mode === 'vortex') && (volt.speed ?? 0) > 30) arms();
      if (volt.flurry || volt.lunge) {
        trigger = (volt.flurry?.hits ?? 0) % 2 === 0 ? 'jab' : 'cross';
        want.armL = want.armR = 1;
        fist = 1;
      } else if (volt.throwT > 0) trigger = 'throw';
    }

    if (trigger && trigger !== this.lastPose) this._play(trigger);
    else if (trigger && !this.action) this._play(trigger);
    this.lastPose = trigger;

    // clip-driven actions replace the rig's procedural version of the same move
    if (this.action || trigger) {
      for (const k of ['armL', 'armR']) if (want[k]) P[k].rotation.set(0, 0, 0);
      if (want.armL) P.foreL.rotation.set(0, 0, 0);
      if (want.armR) P.foreR.rotation.set(0, 0, 0);
      if (want.torso) P.torso.rotation.y = 0;
      if (want.legs && !s.flying) {
        P.legL.rotation.x = P.legR.rotation.x = 0;
      }
      fist = 1;
    }

    const k = 1 - Math.exp(-dt * 16);
    for (const key in want) this.w[key] += (want[key] - this.w[key]) * k;
    this.fistK += (fist - this.fistK) * (1 - Math.exp(-dt * 14));
    this.foot += ((flying || !s.grounded ? 1 - this.w.legs : 0) - this.foot) * (1 - Math.exp(-dt * 8));

    // ---- locomotion clock
    const scale = m.group.scale.x || 1;
    const v = (s.speed ?? 0) / scale;
    this.speed += (v - this.speed) * (1 - Math.exp(-dt * 12));
    const jog = smooth(this.speed, 2.2, 4.5);
    const sprint = smooth(this.speed, 8, 12);
    const stride = THREE.MathUtils.lerp(THREE.MathUtils.lerp(GAIT.Walk_Loop.stride, GAIT.Jog_Fwd_Loop.stride, jog), GAIT.Sprint_Loop.stride, sprint) * this.stance.stride;
    if (s.grounded && !s.flying && this.speed > 0.05) this.cycle = (this.cycle + Math.min(this.speed / stride, 2.8) * dt) % 1;

    // ---- air / landing
    const airborne = !s.grounded && !s.flying;
    if (airborne) {
      this.airTime += dt;
      this.land = -1;
    } else {
      if (this.airTime > 0.3 && s.grounded && this.air > 0.5) this.land = 0;
      this.airTime = 0;
    }
    this.vy = s.verticalSpeed ?? 0;
    this.air += ((airborne && this.airTime > 0.08 ? 1 : 0) - this.air) * (1 - Math.exp(-dt * (airborne ? 9 : 18)));
    if (this.land >= 0) {
      this.land += dt;
      if (this.land > 0.5) this.land = -1;
    }
    if (this.action) {
      this.action.t += dt;
      if (this.action.t > this.action.dur + 0.12) this.action = null;
    }
  }

  // ---------------------------------------------------------------- evaluate
  _sample(name, t, out) {
    const clip = this.clips.get(name);
    for (let i = 0; i < out.q.length; i++) out.q[i].copy(this.restLocal[i]);
    out.p.copy(this.pelvisRest);
    for (const tr of clip.tracks) {
      const v = tr.f.evaluate(t);
      if (tr.pos) out.p.fromArray(v);
      else out.q[tr.i].fromArray(v).normalize();
    }
    return out;
  }
  _loop(name, t, out) {
    const d = this.clips.get(name).duration;
    return this._sample(name, ((t % d) + d) % d, out);
  }
  _gait(name, out) {
    return this._loop(name, (this.cycle + GAIT[name].phase) * this.clips.get(name).duration, out);
  }

  _clipPose() {
    const out = this.poseA,
      tmp = this.poseB;
    const sp = this.speed;
    this._loop('Idle_Loop', this.time, out);
    const moving = smooth(sp, 0.15, 1.2);
    if (moving > 0) {
      const jog = smooth(sp, 2.2, 4.5);
      const sprint = smooth(sp, 8, 12);
      const loco = this.poseC;
      if (sprint >= 1) this._gait('Sprint_Loop', loco);
      else if (jog >= 1) {
        this._gait('Jog_Fwd_Loop', loco);
        if (sprint > 0) loco.blend(this._gait('Sprint_Loop', tmp), sprint);
      } else {
        this._gait('Walk_Loop', loco);
        if (jog > 0) loco.blend(this._gait('Jog_Fwd_Loop', tmp), jog);
      }
      out.blend(loco, moving);
    }
    if (this.air > 0.001) {
      this._loop('Jump_Loop', this.time, this.poseC);
      const rise = smooth(this.vy, 0, 8);
      if (rise > 0) this.poseC.blend(this._sample('Jump_Start', 0.55, tmp), rise * 0.8);
      out.blend(this.poseC, this.air);
    }
    if (this.land >= 0) {
      const k = (1 - this.land / 0.5) * (1 - smooth(sp, 0.5, 5));
      if (k > 0) out.blend(this._sample('Jump_Land', 0.12 + this.land * 1.2, tmp), k);
    }
    const a = this.action;
    if (a) {
      const u = Math.min(a.t / a.dur, 1);
      const fade = smooth(a.t, 0, 0.06) * (1 - smooth(a.t, a.dur - 0.02, a.dur + 0.12));
      this._sample(a.clip, a.from + (a.to - a.from) * u, tmp);
      // standing still the whole body follows the move, on the run only the upper body
      const legs = (1 - moving) * (1 - this.air);
      out.blend(tmp, fade, this.upper);
      if (legs > 0.01) {
        for (let i = 0; i < out.q.length; i++) if (!this.upper[i]) out.q[i].slerp(tmp.q[i], fade * legs);
        out.p.lerp(tmp.p, fade * legs);
      }
    }
    return out;
  }

  solve() {
    const P = this.model.parts;
    const R = this.rig;
    const n = this.bones.length;
    // ---- rig rotations in model space
    R.hips.copy(P.hips.quaternion);
    R.torso.multiplyQuaternions(R.hips, P.torso.quaternion);
    R.spine1.slerpQuaternions(R.hips, R.torso, 0.4);
    R.spine2.slerpQuaternions(R.hips, R.torso, 0.75);
    R.neck.multiplyQuaternions(R.torso, P.neck.quaternion).multiply(P.head.quaternion);
    R.neckMid.slerpQuaternions(R.torso, R.neck, 0.5);
    for (const s of ['L', 'R']) {
      R['arm' + s].multiplyQuaternions(R.torso, P['arm' + s].quaternion);
      R['fore' + s].multiplyQuaternions(R['arm' + s], P['fore' + s].quaternion);
      // the collarbone only shrugs a little when an arm is raised
      R['clav' + s].slerpQuaternions(R.torso, R['arm' + s], 0.12);
      R['leg' + s].multiplyQuaternions(R.hips, P['leg' + s].quaternion);
      R['shin' + s].multiplyQuaternions(R['leg' + s], P['shin' + s].quaternion);
    }

    // ---- clip pose -> model space
    const clip = this._clipPose();
    const cw = this.clipW;
    for (let i = 0; i < n; i++) {
      const p = this.parent[i];
      if (p < 0) cw[i].multiplyQuaternions(this._rootQ(i), clip.q[i]);
      else cw[i].multiplyQuaternions(cw[p], clip.q[i]);
    }

    // ---- compose and write bone locals
    const world = this.world;
    const spread = this.stance;
    for (let i = 0; i < n; i++) {
      const p = this.parent[i];
      const region = this.region[i];
      const w = this.w[region];
      const q = world[i];
      if (this.finger[i]) {
        _q.slerpQuaternions(this.relaxed.q[i], this.fist.q[i], this.fistK);
        _q.slerp(clip.q[i], w);
        q.multiplyQuaternions(world[p], _q);
      } else {
        _q2.copy(cw[i]);
        if (region === 'armL' || region === 'armR') _q2.premultiply(_q3.setFromAxisAngle(Z, region === 'armR' ? spread.arm : -spread.arm));
        else if (region === 'legs' && i !== this.pelvis) _q2.premultiply(_q3.setFromAxisAngle(Z, this.bones[i].name.endsWith('_l') ? spread.leg : -spread.leg));
        _q.slerpQuaternions(this.att[i], _q2, w);
        const f = this.follow[i];
        if (f) q.multiplyQuaternions(R[f], _q);
        else q.copy(_q);
      }
      if (this.foot > 0.01 && this.bones[i].name.startsWith('foot_')) {
        // pointed toes in the air
        _q3.setFromAxisAngle(_v.copy(X).applyQuaternion(world[p]), 0.6 * this.foot);
        q.premultiply(_q3);
      }
      const bone = this.bones[i];
      if (p >= 0) bone.quaternion.copy(_q.copy(world[p]).invert()).multiply(q);
      else bone.quaternion.copy(_q.copy(this._rootQ(i)).invert()).multiply(q);
    }

    // ---- pelvis height: clip motion + the rig's crouch / bob offsets
    const legs = this.w.legs;
    _v.copy(clip.p).sub(this.pelvisRest).multiplyScalar(legs).applyQuaternion(this.pelvisParentQ);
    _v.y += P.hips.position.y - this.hipsBase;
    _v.add(this.restPos[this.pelvis]).applyMatrix4(this.pelvisParentInv);
    this.bones[this.pelvis].position.copy(_v);

    // Titan's rage swell
    if (this.id === 'titan') {
      this.bones[this.byName.get('upperarm_l')].scale.copy(P.armR.scale);
      this.bones[this.byName.get('upperarm_r')].scale.copy(P.armL.scale);
    }
  }

  /** orientation of the (non-bone) parent of a skeleton root */
  _rootQ(i) {
    this.rootQ ??= new Map();
    let q = this.rootQ.get(i);
    if (!q) this.rootQ.set(i, (q = this.restWorld[i].clone().multiply(this.restLocal[i].clone().invert())));
    return q;
  }
}

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, groups } from '../../core/Physics.js';
import { InstancePool } from './InstancePool.js';
import { VARIANTS, vehicleGeometry, carMaterial, carUniforms, pickVariant, paintFor } from './vehicles.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

// ---------------------------------------------------------------------------- models

function part(geo, color, x = 0, y = 0, z = 0) {
  geo = geo.index ? geo.toNonIndexed() : geo;
  geo.translate(x, y, z);
  _c.set(color);
  const n = geo.attributes.position.count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}
const box = (w, h, d, color, x, y, z) => part(new THREE.BoxGeometry(w, h, d), color, x, y, z);
const cyl = (rt, rb, h, color, x, y, z, seg = 8) => part(new THREE.CylinderGeometry(rt, rb, h, seg), color, x, y, z);
const merge = (parts) => mergeGeometries(parts, false);

function carGeo(variant = 'sedan') {
  return vehicleGeometry(variant).clone().translate(0, -0.72, 0);
}

/** Loaded model (ground at y = 0) re-centred on the collider centre. */
function fitted(model, halfY, scale = 1) {
  return model.geometry.clone().scale(scale, scale, scale).translate(0, -halfY, 0);
}

function binGeo() {
  return merge([cyl(0.27, 0.24, 0.86, 0x55595e, 0, -0.03, 0, 12), cyl(0.3, 0.3, 0.07, 0x3d4044, 0, 0.43, 0, 12)]);
}

function barrierGeo() {
  return merge([box(1.54, 0.5, 0.3, 0x9a968e, 0, 0.14, 0), box(1.54, 0.3, 0.6, 0x8d8981, 0, -0.26, 0)]);
}

/** Swap a procedural prop for its real model. Returns { geometry, material } or null. */
function modelFor(sys, type) {
  const m = sys.game.world?.models;
  if (!m) return null;
  if (type === 'hydrant' && m.hydrant) return { geometry: fitted(m.hydrant, 0.42, 1.05), material: m.hydrant.material };
  if (type === 'bin' && m.trashcan) return { geometry: fitted(m.trashcan, 0.46), material: m.trashcan.material };
  if (type === 'barrier' && m.barrier) return { geometry: fitted(m.barrier, 0.41), material: m.barrier.material };
  if (type === 'bench' && m.bench) return { geometry: fitted(m.bench, 0.43), material: m.bench.material };
  if (type === 'lamp' && m.lamp) {
    // lantern post + a small lit bulb inside the lantern head
    const post = fitted(m.lamp, 2.7, 1.4);
    const bulb = new THREE.SphereGeometry(0.13, 8, 6).translate(0, 2.3, 0);
    const flat = (g) => {
      const o = g.index ? g.toNonIndexed() : g;
      for (const k of Object.keys(o.attributes)) if (!['position', 'normal', 'uv'].includes(k)) o.deleteAttribute(k);
      return o;
    };
    return { geometry: mergeGeometries([flat(post), flat(bulb)], true), material: [m.lamp.material, sys.bulbMat] };
  }
  return null;
}

function lampGeo() {
  const body = merge([cyl(0.2, 0.24, 0.5, 0x3a3d40, 0, -3.35, 0), cyl(0.08, 0.12, 7.2, 0x4a4f55, 0, 0, 0), box(1.6, 0.08, 0.08, 0x4a4f55, 0.8, 3.5, 0)]);
  const head = box(0.62, 0.14, 0.32, 0xfff1c8, 1.5, 3.43, 0);
  return mergeGeometries([body, head], true);
}

function tlightGeo() {
  const body = merge([cyl(0.1, 0.12, 5.6, 0x3b3f44, 0, 0, 0), box(3.2, 0.1, 0.1, 0x3b3f44, 1.6, 2.6, 0), box(0.36, 1.0, 0.36, 0x1d1f22, 3.0, 2.05, 0)]);
  const lights = merge([box(0.22, 0.22, 0.05, 0xff2a1a, 3.0, 2.35, 0.19), box(0.22, 0.22, 0.05, 0xffb31a, 3.0, 2.05, 0.19), box(0.22, 0.22, 0.05, 0x2aff5a, 3.0, 1.75, 0.19)]);
  return mergeGeometries([body, lights], true);
}

function hydrantGeo() {
  return merge([cyl(0.17, 0.19, 0.7, 0xc0281e, 0, -0.07, 0), cyl(0.1, 0.18, 0.14, 0xb02018, 0, 0.35, 0), box(0.5, 0.1, 0.1, 0xb02018, 0, 0.05, 0), cyl(0.24, 0.24, 0.06, 0x8a1a14, 0, -0.39, 0)]);
}

function benchGeo() {
  return merge([
    box(1.8, 0.07, 0.5, 0x8a5a33, 0, 0.0, 0),
    box(1.8, 0.4, 0.06, 0x8a5a33, 0, 0.3, -0.25),
    box(0.06, 0.42, 0.45, 0x2c2c2c, 0.8, -0.21, 0),
    box(0.06, 0.42, 0.45, 0x2c2c2c, -0.8, -0.21, 0),
  ]);
}

function dumpsterGeo() {
  return merge([box(2, 1.2, 1.2, 0x2f5a3a, 0, -0.05, 0), box(2.06, 0.08, 1.26, 0x1f3f28, 0, 0.6, 0), box(0.1, 0.1, 1.3, 0x555555, 0.9, -0.3, 0), box(0.1, 0.1, 1.3, 0x555555, -0.9, -0.3, 0)]);
}

function crateGeo() {
  return merge([box(1.1, 1.1, 1.1, 0x9b7445, 0, 0, 0), box(1.13, 0.12, 1.13, 0x6e4f2c, 0, 0.36, 0), box(1.13, 0.12, 1.13, 0x6e4f2c, 0, -0.36, 0)]);
}

/**
 * Prop types. half = collider half-extents (local origin = collider centre). Masses are real-world.
 *  fixed  props start as fixed bodies and snap to dynamic above `snap` power / `snapMomentum` kg·m/s.
 *  hp     cumulative power before wreck/shatter.
 */
export const PROP_TYPES = {
  car: { half: [2.2, 0.72, 0.9], mass: 1450, hp: 1500, friction: 0.9, restitution: 0.08, geo: carGeo },
  bin: { half: [0.3, 0.46, 0.3], mass: 28, hp: 900, friction: 0.5, restitution: 0.25, geo: binGeo },
  barrier: { half: [0.77, 0.41, 0.3], mass: 650, hp: 2500, friction: 0.9, geo: barrierGeo, shatter: 0x9a968e },
  lamp: { half: [0.12, 3.6, 0.12], mass: 180, hp: 900, fixed: true, snap: 320, snapMomentum: 5000, geo: lampGeo, glow: true },
  tlight: { half: [0.15, 2.8, 0.15], mass: 240, hp: 1100, fixed: true, snap: 420, snapMomentum: 7000, geo: tlightGeo, glow: true },
  hydrant: { half: [0.2, 0.42, 0.2], mass: 110, hp: 500, fixed: true, snap: 260, snapMomentum: 3000, geo: hydrantGeo, water: true },
  bench: { half: [0.9, 0.42, 0.3], mass: 70, hp: 350, friction: 0.6, geo: benchGeo, shatter: 0x8a5a33 },
  dumpster: { half: [1.0, 0.65, 0.6], mass: 450, hp: 3000, friction: 0.5, geo: dumpsterGeo },
  crate: { half: [0.55, 0.55, 0.55], mass: 60, hp: 220, friction: 0.6, geo: crateGeo, shatter: 0x9b7445 },
};

const WOOD = { density: 650, friction: 0.6, restitution: 0.1 };
const STEEL = { density: 7800, friction: 0.5, restitution: 0.1 };

// ---------------------------------------------------------------------------- system

export class PropSystem {
  constructor(sys) {
    this.sys = sys;
    this.game = sys.game;
    this.list = [];
    this.pools = {};
    const shadows = sys.budget.shadows;
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.25 });
    this.glowMat = new THREE.MeshStandardMaterial({ vertexColors: true, emissive: 0xffe2a0, emissiveIntensity: 0.3, roughness: 0.4 });
    this.signalMat = new THREE.MeshStandardMaterial({ vertexColors: true, emissive: 0xffffff, emissiveIntensity: 0.6, roughness: 0.4 });
    this.bulbMat = new THREE.MeshStandardMaterial({ color: 0xfff1c8, emissive: 0xffd890, emissiveIntensity: 0.3, roughness: 0.3 });
    this.defs = {};
    const add = (key, geo, material, castShadow) => {
      this.pools[key] = new InstancePool(this.game.scene, geo, material, 16, { maxCapacity: 4096, castShadow: shadows && castShadow });
    };
    for (const [type, def] of Object.entries(PROP_TYPES)) {
      this.defs[type] = def;
      if (type === 'car') {
        for (const v of VARIANTS) add('car:' + v, carGeo(v), carMaterial(), true);
        continue;
      }
      const model = modelFor(this, type);
      if (model && type === 'lamp') this.defs[type] = { ...def, half: [0.12, 2.7, 0.12] };
      if (model && type === 'bench') this.defs[type] = { ...def, half: [1.2, 0.43, 0.32] };
      let material = this.mat;
      if (type === 'lamp') material = [this.mat, this.glowMat];
      if (type === 'tlight') material = [this.mat, this.signalMat];
      add(type, model?.geometry ?? def.geo(), model?.material ?? material, type !== 'hydrant');
    }
    this.burning = new Set();
    this.spraying = new Set();
    this.groundSnapPending = [];
  }

  // -------------------------------------------------------------- creation

  /**
   * Create a prop. pos = ground contact point (feet); rotY radians.
   * opts: { color, awake, velocity }
   */
  create(type, pos, rotY = 0, opts = {}) {
    const def = this.defs[type];
    const { R, physics } = this.game;
    const variant = type === 'car' ? (opts.variant ?? pickVariant()) : null;
    const pool = this.pools[variant ? 'car:' + variant : type];
    const idx = pool.alloc();
    if (idx < 0) return null;
    const half = def.half;
    const center = new THREE.Vector3(pos.x, (pos.y ?? 0) + half[1] + 0.005, pos.z);
    const quat = new THREE.Quaternion().setFromAxisAngle(UP, rotY);
    const fixed = !!def.fixed;
    const bd = fixed ? R.RigidBodyDesc.fixed() : R.RigidBodyDesc.dynamic().setLinearDamping(0.05).setAngularDamping(0.25);
    bd.setTranslation(center.x, center.y, center.z).setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
    if (!fixed && !opts.awake && !opts.velocity) bd.setSleeping(true);
    if (opts.velocity) bd.setLinvel(opts.velocity.x, opts.velocity.y, opts.velocity.z);
    const body = physics.world.createRigidBody(bd);
    const cd = R.ColliderDesc.cuboid(half[0], half[1], half[2])
      .setMass(def.mass)
      .setFriction(def.friction ?? 0.7)
      .setRestitution(def.restitution ?? 0.1)
      .setCollisionGroups(groups(G.PROP));
    if (fixed) cd.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    const collider = physics.world.createCollider(cd, body);
    const color = new THREE.Color(opts.color ?? (variant ? paintFor(variant) : 0xffffff));
    const p = {
      kind: 'prop',
      type,
      variant,
      def,
      body,
      collider,
      pool,
      idx,
      color,
      mass: def.mass,
      hp: def.hp,
      maxHp: def.hp,
      halfMax: Math.max(...half),
      scale: new THREE.Vector3(1, 1, 1),
      fixed,
      basePos: center.clone(),
      lastV: new THREE.Vector3(),
      lastSpeed: 0,
      gen: 0,
    };
    const userData = { type: 'prop', prop: p };
    const entry = { body, collider, mesh: null, userData, onSync: (t, r) => pool.setTRS(idx, t, r, p.scale) };
    userData.entry = entry;
    p.entry = entry;
    physics.byHandle.set(collider.handle, userData);
    if (!fixed) physics.tracked.add(entry);
    pool.setColor(idx, color);
    pool.setTRS(idx, center, quat, p.scale);
    this.list.push(p);
    return p;
  }

  remove(p) {
    if (p.removed) return;
    p.removed = true;
    const physics = this.game.physics;
    if (physics.tracked.has(p.entry)) physics.remove(p.entry);
    else physics.removeBody(p.body);
    p.pool.release(p.idx);
    this.burning.delete(p);
    const i = this.list.indexOf(p);
    if (i >= 0) this.list.splice(i, 1);
  }

  /** Fixed prop -> dynamic (snapped off its base). */
  snap(p, dir, power) {
    if (!p.fixed || p.removed) return;
    const { R, physics } = this.game;
    p.fixed = false;
    p.body.setBodyType(R.RigidBodyType.Dynamic, true);
    p.collider.setActiveEvents(R.ActiveEvents.NONE);
    physics.tracked.add(p.entry);
    if (dir) {
      const k = Math.min(power * 0.6, p.mass * 18);
      const t = p.body.translation();
      p.body.applyImpulseAtPoint({ x: dir.x * k, y: Math.max(dir.y, 0.1) * k, z: dir.z * k }, { x: t.x, y: t.y + p.def.half[1] * 0.8, z: t.z }, true);
    }
    this.game.audio.play('smash', { position: p.basePos, volume: 0.5, pitch: 1.4 });
    this.game.fx.burst(p.basePos, { count: 10, color: 0xffd080, speed: 5, life: 0.4, size: 0.2 });
    if (p.def.water) {
      p.waterT = 25;
      this.spraying.add(p);
    }
  }

  // -------------------------------------------------------------- placement

  /** Populate streets. Uses game.world.roads when it can parse it, otherwise building perimeters. */
  populate(buildings) {
    const k = this.sys.budget.props;
    const want = {
      car: Math.round(60 * k),
      lamp: Math.round(55 * k),
      tlight: Math.round(14 * k),
      hydrant: Math.round(18 * k),
      bench: Math.round(18 * k),
      dumpster: Math.round(12 * k),
      crate: Math.round(18 * k),
      bin: Math.round(26 * k),
      barrier: Math.round(12 * k),
    };
    const spawn = this.game.world.spawnPoint ?? new THREE.Vector3();
    const occ = new Set();
    const key = (x, z) => `${Math.floor(x / 2)},${Math.floor(z / 2)}`;
    const free = (x, z, r) => {
      for (let dx = -r; dx <= r; dx += 2) for (let dz = -r; dz <= r; dz += 2) if (occ.has(key(x + dx, z + dz))) return false;
      return true;
    };
    const mark = (x, z, r) => {
      for (let dx = -r; dx <= r; dx += 2) for (let dz = -r; dz <= r; dz += 2) occ.add(key(x + dx, z + dz));
    };
    const blocked = (x, z, margin) => {
      for (const b of buildings) {
        const a = b.aabb;
        if (x < a.min.x - margin || x > a.max.x + margin || z < a.min.z - margin || z > a.max.z + margin) continue;
        b.toLocal(_v.set(x, 0, z), _v2);
        if (Math.abs(_v2.x) < b.w / 2 + margin && Math.abs(_v2.z) < b.d / 2 + margin) return true;
      }
      // keep the hero spawn clear
      return Math.hypot(x - spawn.x, z - spawn.z) < 6;
    };
    const place = (type, x, z, rot, r = 2) => {
      if (want[type] <= 0 || blocked(x, z, type === 'car' ? 1.2 : 0.6) || !free(x, z, r)) return false;
      if (Math.abs(x) > 2000 || Math.abs(z) > 2000) return false;
      const p = this.create(type, { x, y: 0, z }, rot);
      if (!p) return false;
      mark(x, z, r);
      want[type]--;
      this.groundSnapPending.push(p);
      return true;
    };

    // 1) roads: parked cars along both curbs, nearest the spawn first so the budget is spent where the player is
    const mid = (r) => ((r.a.x + r.b.x) / 2 - spawn.x) ** 2 + ((r.a.z + r.b.z) / 2 - spawn.z) ** 2;
    const roads = parseRoads(this.game.world.roads).sort((a, b) => mid(a) - mid(b));
    const rnd = mulberry(1234);
    for (const r of roads) {
      const dx = r.b.x - r.a.x,
        dz = r.b.z - r.a.z;
      const len = Math.hypot(dx, dz);
      if (len < 8) continue;
      const ux = dx / len,
        uz = dz / len;
      const rot = Math.atan2(-uz, ux);
      for (const side of [-1, 1]) {
        const off = r.width / 2 - 1.4;
        for (let s = 6 + rnd() * 8; s < len - 6; s += 6 + rnd() * 14) {
          const x = r.a.x + ux * s - uz * off * side,
            z = r.a.z + uz * s + ux * off * side;
          place('car', x, z, rot + (side > 0 ? Math.PI : 0), 3);
        }
        // lamps on sidewalk edge
        for (let s = 10; s < len - 5; s += 24) {
          const o = r.width / 2 + 1.2;
          place('lamp', r.a.x + ux * s - uz * o * side, r.a.z + uz * s + ux * o * side, rot + (side > 0 ? Math.PI / 2 : -Math.PI / 2), 1);
        }
      }
    }

    // 2) building perimeters, nearest to spawn first
    const order = [...buildings].sort((a, b) => a.pos.distanceToSquared(spawn) - b.pos.distanceToSquared(spawn));
    const tmp = new THREE.Vector3();
    for (const b of order) {
      const edges = [
        { ax: 0, s: 1 },
        { ax: 0, s: -1 },
        { ax: 2, s: 1 },
        { ax: 2, s: -1 },
      ];
      for (const e of edges) {
        const L = e.ax === 0 ? b.d : b.w; // edge length
        const D = e.ax === 0 ? b.w / 2 : b.d / 2; // distance to facade
        const local = (along, out) => (e.ax === 0 ? tmp.set(e.s * (D + out), 0, along) : tmp.set(along, 0, e.s * (D + out)));
        const edgeRot = b.rotY + (e.ax === 0 ? Math.PI / 2 : 0);
        const facing = b.rotY + (e.ax === 0 ? (e.s > 0 ? 0 : Math.PI) : e.s > 0 ? -Math.PI / 2 : Math.PI / 2);
        // sidewalk furniture ~2.2 m out
        for (let a = -L / 2 + 3; a < L / 2 - 2; a += 7 + rnd() * 6) {
          const r = rnd();
          const type = r < 0.28 ? 'lamp' : r < 0.4 ? 'hydrant' : r < 0.55 ? 'bench' : r < 0.7 ? 'bin' : r < 0.78 ? 'barrier' : r < 0.86 ? 'dumpster' : r < 0.93 ? 'crate' : 'tlight';
          if (type === 'crate' && b.style !== 'industrial' && rnd() < 0.6) continue;
          b.toWorld(local(a, type === 'lamp' || type === 'tlight' ? 3.2 : 2.0).x, 0, tmp.z, _v);
          place(type, _v.x, _v.z, type === 'lamp' || type === 'tlight' ? facing : edgeRot, 1);
        }
        // parked cars ~6 m out (only if roads were not parsed)
        if (!roads.length) {
          for (let a = -L / 2 + 3; a < L / 2 - 3; a += 6 + rnd() * 10) {
            b.toWorld(local(a, 6).x, 0, tmp.z, _v);
            place('car', _v.x, _v.z, edgeRot + (rnd() < 0.5 ? Math.PI : 0), 3);
          }
        }
      }
      if (Object.values(want).every((n) => n <= 0)) break;
    }
    // 3) no buildings at all: grid around origin
    if (!buildings.length) {
      const types = Object.keys(want);
      for (let i = 0; i < 200; i++) {
        const t = types[i % types.length];
        place(t, (rnd() - 0.5) * 160, (rnd() - 0.5) * 160, rnd() * Math.PI * 2, 2);
      }
    }
  }

  /** After the first physics step: drop props onto whatever ground the World built. */
  snapToGround() {
    const physics = this.game.physics;
    const dir = { x: 0, y: -1, z: 0 };
    for (const p of this.groundSnapPending) {
      if (p.removed) continue;
      const t = p.body.translation();
      let hit = physics.raycast({ x: t.x, y: 4, z: t.z }, dir, 12, G.STATIC);
      if (hit && hit.userData?.type === 'building') hit = null;
      const gy = hit && hit.normal.y > 0.6 ? hit.point.y : 0;
      const y = gy + p.def.half[1] + 0.005;
      if (Math.abs(y - t.y) < 0.004) continue;
      p.body.setTranslation({ x: t.x, y, z: t.z }, false);
      p.basePos.y = y;
      p.pool.setTRS(p.idx, p.body.translation(), p.body.rotation(), p.scale);
    }
    this.groundSnapPending.length = 0;
  }

  // -------------------------------------------------------------- damage

  damage(info, kind) {
    const c = info.center;
    const R = Math.max(info.radius * kind.radius, 0.5);
    const kmult = kind.scorch === 1 ? 0.5 : kind.ice ? 0.3 : kind.mult;
    for (let n = this.list.length - 1; n >= 0; n--) {
      const p = this.list[n];
      if (!p || p.removed) continue;
      const t = p.fixed ? p.basePos : p.body.translation();
      const dx = t.x - c.x,
        dy = t.y - c.y,
        dz = t.z - c.z;
      const reach = R + p.halfMax;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > reach * reach) continue;
      const d = Math.sqrt(d2);
      const pp = info.power * kmult * (1 - d / reach);
      if (pp < 5) continue;
      this.hit(p, pp, _v.set(dx, dy, dz).multiplyScalar(1 / Math.max(d, 0.01)), info);
    }
  }

  /** Apply `power` of damage to a prop. dir = push direction (unit). */
  hit(p, power, dir, info = {}) {
    if (p.removed) return;
    const kind = info.kind;
    if (p.fixed && power > p.def.snap) this.snap(p, dir, power * 8);
    p.hp -= power;
    if (p.type === 'car') {
      if ((kind === 'fire' || kind === 'explosive' || kind === 'energy') && !p.burning && !p.wrecked && power > 60) {
        p.burning = 3 + Math.random() * 4;
        this.burning.add(p);
      }
      if (kind === 'ice' && !p.wrecked) {
        p.color.lerp(_c.setRGB(0.75, 0.9, 1.1), 0.5);
        p.pool.setColor(p.idx, p.color);
      }
      if (!p.dented && p.hp < p.maxHp * 0.6) {
        p.dented = true;
        p.scale.set(1, 0.86, 0.96);
        p.color.multiplyScalar(0.8);
        p.pool.setColor(p.idx, p.color);
        p.pool.setTRS(p.idx, p.body.translation(), p.body.rotation(), p.scale);
      }
      if (p.hp <= 0 && !p.wrecked) this.sys.queueExplosion(p);
    } else if (p.def.shatter && p.hp <= 0) {
      this.shatter(p);
    } else if (p.fixed && p.hp <= 0) {
      this.snap(p, dir, power * 8);
    }
  }

  shatter(p) {
    const t = p.body.translation();
    const pos = new THREE.Vector3(t.x, t.y, t.z);
    const color = new THREE.Color(p.def.shatter);
    const v = p.body.linvel();
    this.remove(p);
    this.game.fx.burst(pos, { count: 18, color: p.def.shatter, speed: 6, life: 0.7, size: 0.25 });
    this.game.audio.play('smash', { position: pos, volume: 0.5, pitch: 1.6 });
    const n = this.sys.debris.ensure(3);
    for (let i = 0; i < n; i++) {
      _q.setFromAxisAngle(_v.set(Math.random(), Math.random(), Math.random()).normalize(), Math.random() * 6);
      this.sys.debris.spawnSmall(
        _v2.set(pos.x + (Math.random() - 0.5) * 0.6, pos.y + Math.random() * 0.4, pos.z + (Math.random() - 0.5) * 0.6),
        _q,
        new THREE.Vector3(0.9 + Math.random() * 0.4, 0.06, 0.15 + Math.random() * 0.1),
        { material: WOOD, color, vel: new THREE.Vector3(v.x + (Math.random() - 0.5) * 6, v.y + Math.random() * 4, v.z + (Math.random() - 0.5) * 6), gen: 2 },
      );
    }
  }

  /** Fuel explosion: wreck the car, launch it, queue area damage (handled by Destruction). */
  explodeCar(p) {
    if (p.removed || p.wrecked) return null;
    p.wrecked = true;
    p.burning = 0;
    p.smoulder = 12;
    this.burning.add(p);
    p.color.setRGB(0.07, 0.065, 0.06);
    p.pool.setColor(p.idx, p.color);
    if (!p.dented) {
      p.dented = true;
      p.scale.set(1, 0.86, 0.96);
    }
    const t = p.body.translation();
    const pos = new THREE.Vector3(t.x, t.y, t.z);
    if (!p.grabbed) {
      p.body.wakeUp();
      p.body.applyImpulse({ x: (Math.random() - 0.5) * p.mass * 3, y: p.mass * 7, z: (Math.random() - 0.5) * p.mass * 3 }, true);
      p.body.applyTorqueImpulse({ x: (Math.random() - 0.5) * p.mass * 6, y: 0, z: (Math.random() - 0.5) * p.mass * 6 }, true);
    }
    const fx = this.game.fx;
    fx.flash(pos, 0xff8833, 90, 45, 0.45);
    fx.burst(pos, { count: 70, color: 0xff7722, speed: 15, life: 1.0, size: 0.9 });
    fx.burst(pos, { count: 30, color: 0xffd060, speed: 8, life: 0.6, size: 1.3 });
    fx.dust(pos, 5, 6);
    fx.shockwave(pos, 12, 0xffa040, 0.5);
    this.game.audio.play('explosion', { position: pos, volume: 1 });
    return pos;
  }

  // -------------------------------------------------------------- update

  update(dt) {
    const fx = this.game.fx;
    const low = this.game.quality === 'low';
    this._fxT = (this._fxT ?? 0) + dt;
    const tick = this._fxT > (low ? 0.09 : 0.05);
    if (tick) this._fxT = 0;
    for (const p of this.burning) {
      if (p.removed) {
        this.burning.delete(p);
        continue;
      }
      const t = p.body.translation();
      if (p.burning > 0) {
        p.burning -= dt;
        if (tick) fx.burst(_v.set(t.x, t.y + 0.6, t.z), { count: 4, color: 0xff6a1a, speed: 2.5, dir: UP, spread: 0.7, gravity: -3, life: 0.7, size: 0.8 });
        if (p.burning <= 0) this.sys.queueExplosion(p);
      } else if (p.smoulder > 0) {
        p.smoulder -= dt;
        if (tick && Math.random() < 0.5) fx.burst(_v.set(t.x, t.y + 0.5, t.z), { count: 2, color: 0xff5a10, speed: 1.5, dir: UP, spread: 0.6, gravity: -2, life: 0.6, size: 0.6 });
      } else this.burning.delete(p);
    }
    for (const p of this.spraying) {
      p.waterT -= dt;
      if (p.waterT <= 0) {
        this.spraying.delete(p);
        continue;
      }
      if (tick) fx.burst(_v.set(p.basePos.x, p.basePos.y - 0.2, p.basePos.z), { count: low ? 4 : 7, color: 0xa8d4ff, speed: 13, dir: UP, spread: 0.2, gravity: 9.81, life: 1.4, size: 0.35 });
    }
    for (const k in this.pools) this.pools[k].flush();
  }

  setNight(nf) {
    this.glowMat.emissiveIntensity = 0.15 + nf * 2.5;
    this.bulbMat.emissiveIntensity = 0.3 + nf * 5;
    carUniforms.uNight.value = nf;
  }
}

// ---------------------------------------------------------------------------- helpers

function mulberry(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pt = (p) => (p && typeof p.x === 'number' ? { x: p.x, z: typeof p.z === 'number' ? p.z : (p.y ?? 0) } : Array.isArray(p) ? { x: p[0], z: p[p.length - 1] } : null);

/** Tolerant road parser: segments {a,b}|{start,end}|{from,to}|{p0,p1}|{points}|rects {position|center,size}|{x,z,length,width,rotationY}. */
export function parseRoads(roads) {
  const out = [];
  if (!roads) return out;
  const arr = Array.isArray(roads) ? roads : Array.isArray(roads.segments) ? roads.segments : [];
  for (const r of arr) {
    if (!r) continue;
    const width = r.width ?? r.w ?? 12;
    const a = pt(r.a ?? r.start ?? r.from ?? r.p0),
      b = pt(r.b ?? r.end ?? r.to ?? r.p1);
    if (a && b) {
      out.push({ a, b, width });
      continue;
    }
    if (Array.isArray(r.points) && r.points.length > 1) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const p0 = pt(r.points[i]),
          p1 = pt(r.points[i + 1]);
        if (p0 && p1) out.push({ a: p0, b: p1, width });
      }
      continue;
    }
    const c = pt(r.position ?? r.center) ?? (typeof r.x === 'number' ? { x: r.x, z: r.z ?? 0 } : null);
    if (!c) continue;
    if (r.size) {
      const sx = r.size.x,
        sz = r.size.z ?? r.size.y;
      if (sx >= sz) out.push({ a: { x: c.x - sx / 2, z: c.z }, b: { x: c.x + sx / 2, z: c.z }, width: sz });
      else out.push({ a: { x: c.x, z: c.z - sz / 2 }, b: { x: c.x, z: c.z + sz / 2 }, width: sx });
    } else if (r.length) {
      const rot = r.rotationY ?? (r.axis === 'z' ? Math.PI / 2 : 0);
      const ux = Math.cos(rot),
        uz = -Math.sin(rot);
      out.push({ a: { x: c.x - (ux * r.length) / 2, z: c.z - (uz * r.length) / 2 }, b: { x: c.x + (ux * r.length) / 2, z: c.z + (uz * r.length) / 2 }, width });
    }
  }
  return out.filter((r) => Number.isFinite(r.a.x + r.a.z + r.b.x + r.b.z + r.width));
}

export { STEEL };

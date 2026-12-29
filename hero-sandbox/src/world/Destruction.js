import * as THREE from 'three';
import { BUDGET, kindOf, JOULES_PER_POWER } from './destruction/config.js';
import { DestructibleBuilding, greedyBoxes } from './destruction/DestructibleBuilding.js';
import { DebrisSystem } from './destruction/Debris.js';
import { PropSystem } from './destruction/Props.js';
import { GeoBuilder } from './destruction/GeoBuilder.js';
import { InstancePool } from './destruction/InstancePool.js';
import { createFacadeMaterial, createConcreteTexture } from './destruction/textures.js';

/**
 * Destruction orchestrator.
 *   destruction.init()                 consume game.world.buildings, create destructible structures + props
 *   destruction.damageSphere(info)     info = { center, radius, power, kind, direction?, fromHero? } (from game.damage)
 *   destruction.update(dt)             collapses, chunk impacts, debris budget, mesh/collider rebuilds, night lights
 *   destruction.findGrabbable(pos, radius) -> { obj, entry, body, mass, mesh, kind } | null
 *   destruction.grab(item) -> { setTransform(pos, quat) }; holdAt(item, pos, quat); release(item, velocity)
 *   destruction.spawnCar(pos, yaw, color, variant) -> prop   (Traffic hands wrecked cars over;
 *                                      yaw = heading of the car's +x axis)
 *   destruction.stats                  { debrisCount, destroyedBuildings, collapses, props }
 *
 * Intact buildings are drawn as merged per-style meshes in 160 m tiles (few draw calls). The first time a
 * building is hurt it leaves its tile and gets its own voxel mesh; the tile is rebuilt without it.
 */
const TILE = 160;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _c = new THREE.Color();
const SOOT = new THREE.Color(0x1c1a18);
const GREY = new THREE.Color(0.55, 0.54, 0.5);

export class Destruction {
  constructor(game) {
    this.game = game;
    this.stats = { debrisCount: 0, destroyedBuildings: 0, collapses: 0, props: 0 };
    this.frame = 0;
    this.buildings = [];
    this.tiles = new Map();
    this.explosions = [];
    this.pendingIntegrity = new Set();
    this.breakQueue = [];
    this.chunkImpacts = [];
    this._dmgEmitT = -1;
    this._night = -1;
  }

  init() {
    const game = this.game;
    this.budget = BUDGET[game.quality] ?? BUDGET.medium;
    this.concreteTex = createConcreteTexture();
    this.facadeMats = {};
    for (const s of ['glass', 'concrete', 'brick', 'industrial']) this.facadeMats[s] = createFacadeMaterial(s);
    this.structMat = new THREE.MeshStandardMaterial({ map: this.concreteTex, vertexColors: true, roughness: 0.92, metalness: 0.02 });
    this.group = new THREE.Group();
    this.group.name = 'destruction';
    game.scene.add(this.group);

    const ac = game.world?.models?.aircon;
    const maxAc = this.budget.aircons;
    if (ac && maxAc) this.acPool = new InstancePool(game.scene, ac.geometry.clone().translate(0, -0.35, 0), ac.material, 256, { maxCapacity: maxAc });

    this.debris = new DebrisSystem(this);
    this.props = new PropSystem(this);

    (game.world?.buildings ?? []).forEach((desc, i) => {
      const b = new DestructibleBuilding(this, desc, i);
      this.buildings.push(b);
      const key = `${Math.floor(b.pos.x / TILE)},${Math.floor(b.pos.z / TILE)},${b.style}`;
      let tile = this.tiles.get(key);
      if (!tile) this.tiles.set(key, (tile = { key, style: b.style, list: [], mesh: null, dirty: true }));
      tile.list.push(b);
      b.tile = tile;
    });
    for (const t of this.tiles.values()) this._buildTile(t);
    for (const b of this.buildings) b.syncAircons();

    try {
      this.props.populate(this.buildings);
    } catch (e) {
      console.warn('[destruction] prop placement failed', e);
    }
  }

  // ------------------------------------------------------------------ merged intact meshes

  _buildTile(tile) {
    tile.dirty = false;
    const gb = new GeoBuilder();
    let any = false;
    for (const b of tile.list) {
      if (b.state !== 'intact') continue;
      b.writeIntact(gb);
      any = true;
    }
    if (!tile.mesh) {
      tile.mesh = new THREE.Mesh(new THREE.BufferGeometry(), [this.facadeMats[tile.style], this.structMat]);
      tile.mesh.castShadow = this.budget.shadows;
      tile.mesh.receiveShadow = true;
      tile.mesh.name = 'buildings-' + tile.key;
      this.group.add(tile.mesh);
    } else {
      tile.mesh.geometry.dispose();
      tile.mesh.geometry = new THREE.BufferGeometry();
    }
    gb.build(tile.mesh.geometry);
    tile.mesh.geometry.computeBoundingSphere();
    tile.mesh.visible = any;
  }

  _detach(b) {
    if (b.state !== 'intact') return;
    b.state = 'damaged';
    if (b.tile) b.tile.dirty = true;
    b.meshDirty = true;
  }

  // ------------------------------------------------------------------ damage

  damageSphere(info) {
    if (!info?.center || !(info.power > 0)) return;
    const kind = kindOf(info.kind);
    const now = this.game.time;
    const c = info.center;
    const reach = Math.max(info.radius * kind.radius, 0.75) * 1.6 + 1;
    let anyBuilding = false;
    for (const b of this.buildings) {
      if (b.alive === 0) continue;
      if (b.aabb.distanceToPoint(c) > reach) continue;
      const res = b.applyDamage(info, kind, now, b.toLocal(c, _v));
      if (!res.changed) continue;
      anyBuilding = true;
      this._detach(b);
      if (res.destroyed.length) {
        this._spawnCellDebris(b, res.destroyed, c, kind, info);
        this.pendingIntegrity.add(b);
      }
      if (res.cracked.length) this._shatterGlass(b, res.cracked, c);
    }
    if (anyBuilding && now - this._dmgEmitT > 0.1) {
      this._dmgEmitT = now;
      this.game.events.emit('building:damaged', { position: c.clone(), power: info.power, kind: info.kind });
    }
    this.props.damage(info, kind);
    // blast breaks loose slabs
    const R = Math.max(info.radius * kind.radius, 0.75);
    for (const d of this.debris.live) {
      if (!d || d.removed || !d.big || d.grabbed) continue;
      const t = d.entry.body.translation();
      const dist = Math.max(0, Math.hypot(t.x - c.x, t.y - c.y, t.z - c.z) - d.halfMax);
      if (dist < R && info.power * kind.mult * (1 - dist / R) > d.building.mat.strength * 1.5) this.breakQueue.push(d);
    }
  }

  /** Chunks fly out of destroyed cells. */
  _spawnCellDebris(b, cells, center, kind, info) {
    const mat = b.mat;
    const want = Math.min(Math.ceil(cells.length * this.budget.chunksPerCell * kind.debris), 40);
    const n = this.debris.ensure(want);
    const base = new THREE.Color(mat.debris ?? 0x999999);
    const speed = Math.min(22, 4 + Math.sqrt(info.power / mat.strength) * 5) * kind.speed;
    const sz = Math.min(b.cw, b.ch, b.cd);
    for (let s = 0; s < n; s++) {
      const cell = cells[s % cells.length];
      b.cellCenterLocal(cell, _v2);
      const pos = b.toWorld(
        _v2.x + (Math.random() - 0.5) * b.cw * 0.7,
        _v2.y + (Math.random() - 0.5) * b.ch * 0.7,
        _v2.z + (Math.random() - 0.5) * b.cd * 0.7,
        new THREE.Vector3(),
      );
      const dir = _v3.copy(pos).sub(center);
      if (dir.lengthSq() < 1e-4) dir.set(Math.random() - 0.5, 0.5, Math.random() - 0.5);
      dir.normalize();
      if (info.direction) dir.addScaledVector(info.direction, 0.8).normalize();
      dir.y += 0.25;
      const vel = dir.clone().multiplyScalar(speed * (0.5 + Math.random() * 0.7));
      const size = new THREE.Vector3(sz * (0.18 + Math.random() * 0.3), sz * (0.12 + Math.random() * 0.22), sz * (0.18 + Math.random() * 0.3));
      _q.setFromEuler(_e.set(Math.random() * 6, Math.random() * 6, Math.random() * 6));
      _c.copy(base).multiplyScalar(0.8 + Math.random() * 0.35);
      if (b.scorch[cell] > 0.3) _c.lerp(SOOT, 0.6);
      this.debris.spawnSmall(pos, _q, size, {
        material: mat,
        color: _c,
        vel,
        angvel: { x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 8, z: (Math.random() - 0.5) * 8 },
        gen: 1,
      });
    }
    if (!info.noFx) {
      b.cellCenterLocal(cells[0], _v2);
      const at = b.toWorld(_v2.x, _v2.y, _v2.z, new THREE.Vector3());
      this.game.fx.dust(at, Math.min(3 + cells.length * 0.6, 12), Math.min(4 + cells.length, 14));
    }
  }

  _shatterGlass(b, cells, center) {
    const g = (b.mat.glass ?? 0.3) * this.budget.glass;
    if (g <= 0.05) return;
    const n = Math.min(cells.length, 6);
    for (let s = 0; s < n; s++) {
      b.cellCenterLocal(cells[s], _v2);
      const pos = b.toWorld(_v2.x, _v2.y, _v2.z, new THREE.Vector3());
      this.game.fx.burst(pos, { count: Math.round(10 * g) + 2, color: 0xcfe8ff, speed: 7, life: 0.9, size: 0.14 });
    }
    this.game.audio?.play?.('glass', { position: center, volume: Math.min(1, 0.35 + cells.length * 0.08), pitch: 0.9 + Math.random() * 0.3 });
  }

  // ------------------------------------------------------------------ collapse

  _integrity(b) {
    if (b.alive === 0) return;
    const res = b.checkIntegrity();
    if (!res) return;
    const { falling, crushed, tilt } = res;
    const game = this.game;
    const fx = game.fx;
    const before = b.alive;

    if (crushed.length) {
      b.removeCells(crushed);
      this._spawnCellDebris(b, crushed, b.center, kindOf('blunt'), { power: b.mat.strength * 2, noFx: true });
      const lvl = Math.floor(crushed[0] / (b.nx * b.nz));
      fx.dust(b.toWorld(0, (lvl + 0.5) * b.ch, 0, new THREE.Vector3()), Math.max(b.w, b.d) * 0.8, 16);
    }

    if (falling.length) {
      const mask = new Uint8Array(b.N);
      for (const c of falling) mask[c] = 1;
      // slab-sized chunks so they tumble and break apart like real floors
      const maxDim = Math.max(2, Math.round(9 / Math.max(b.cw, b.cd)));
      const boxes = greedyBoxes(mask, b.nx, b.ny, b.nz, maxDim, Math.max(2, Math.round(10 / b.ch)));
      boxes.sort((a, c) => a[1] - c[1]);
      const room = this.debris.ensure(boxes.length, true);
      const bq = b.quat;
      const quat = new THREE.Quaternion(bq.x, bq.y, bq.z, bq.w);
      const tiltW = tilt ? b.dirToWorld(tilt.x, 0, tilt.z, new THREE.Vector3()) : null;
      for (let n = 0; n < boxes.length; n++) {
        const [i0, j0, k0, i1, j1, k1] = boxes[n];
        const lx = -b.w / 2 + ((i0 + i1 + 1) / 2) * b.cw,
          ly = ((j0 + j1 + 1) / 2) * b.ch,
          lz = -b.d / 2 + ((k0 + k1 + 1) / 2) * b.cd;
        const pos = b.toWorld(lx, ly, lz, new THREE.Vector3());
        if (n < room) {
          const vel = new THREE.Vector3((Math.random() - 0.5) * 0.6, -0.5, (Math.random() - 0.5) * 0.6);
          let angvel = { x: (Math.random() - 0.5) * 0.2, y: (Math.random() - 0.5) * 0.1, z: (Math.random() - 0.5) * 0.2 };
          if (tiltW) {
            // topple: higher blocks lean further out
            vel.addScaledVector(tiltW, Math.min(6, 0.6 + ly * 0.06));
            const axis = _v.set(0, 1, 0).cross(tiltW).normalize();
            const w = Math.min(0.6, 0.15 + 3 / Math.max(6, ly));
            angvel = { x: axis.x * w, y: 0, z: axis.z * w };
          }
          this.debris.spawnBig(b, boxes[n], pos, quat, { vel, angvel, gen: 1 });
        } else {
          // over the body budget: drops straight into rubble
          const sx = (i1 - i0 + 1) * b.cw,
            sz = (k1 - k0 + 1) * b.cd;
          _c.copy(b.color).lerp(GREY, 0.5);
          this.debris.rubblePile(pos.setY(b.pos.y + 0.5), sx * 0.5, sz * 0.5, sx * sz * (j1 - j0 + 1) * b.ch * 0.3, _c);
        }
      }
      b.removeCells(falling);
      this.stats.collapses++;
      fx.dust(b.toWorld(0, 1, 0, new THREE.Vector3()), Math.max(b.w, b.d) * 1.2, 24);
      fx.shake(Math.min(1.2, 0.3 + falling.length / 300), 0.8);
    }

    if (!b.counted && (b.alive < b.N * 0.45 || (before - b.alive) / b.N > 0.3)) {
      b.counted = true;
      b.state = 'destroyed';
      this.stats.destroyedBuildings++;
      game.events.emit('building:collapsed', { building: b.desc, destructible: b, position: b.center.clone() });
    }
  }

  /** A big chunk hit something hard or got blasted: split it, or settle it as rubble. */
  breakChunk(d, at = null, final = false) {
    if (!d || d.removed) return;
    const b = d.building;
    const body = d.entry.body;
    const t = body.translation();
    const r = body.rotation();
    const lv = body.linvel();
    const pos = new THREE.Vector3(t.x, t.y, t.z);
    const fx = this.game.fx;
    const [i0, j0, k0, i1, j1, k1] = d.box;
    const ext = [i1 - i0 + 1, j1 - j0 + 1, k1 - k0 + 1];
    const cells = ext[0] * ext[1] * ext[2];
    const len = [ext[0] * b.cw, ext[1] * b.ch, ext[2] * b.cd];
    const ax = len[0] >= len[1] && len[0] >= len[2] ? 0 : len[1] >= len[2] ? 1 : 2;
    if (final || d.gen >= 3 || cells <= 1 || ext[ax] < 2) {
      this.debris.freeze(d);
      fx.dust(pos, Math.min(8, d.halfMax * 1.5), 8);
      return;
    }
    const parts = ext[ax] >= 3 && len[ax] > 12 ? 3 : 2;
    if (this.debris.ensure(parts, true) < parts) {
      this.debris.freeze(d);
      return;
    }
    const quat = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const cx = (i0 + i1 + 1) / 2,
      cy = (j0 + j1 + 1) / 2,
      cz = (k0 + k1 + 1) / 2;
    const lo = [i0, j0, k0],
      hi = [i1, j1, k1];
    const step = ext[ax] / parts;
    this.debris.remove(d);
    for (let p = 0; p < parts; p++) {
      const a = lo[ax] + Math.round(p * step);
      const z = p === parts - 1 ? hi[ax] : lo[ax] + Math.round((p + 1) * step) - 1;
      if (z < a) continue;
      const box = [i0, j0, k0, i1, j1, k1];
      box[ax] = a;
      box[ax + 3] = z;
      const off = new THREE.Vector3(((box[0] + box[3] + 1) / 2 - cx) * b.cw, ((box[1] + box[4] + 1) / 2 - cy) * b.ch, ((box[2] + box[5] + 1) / 2 - cz) * b.cd).applyQuaternion(quat);
      const out = off.clone().normalize().multiplyScalar(1.5 + Math.random() * 2);
      this.debris.spawnBig(b, box, pos.clone().add(off), quat, {
        vel: new THREE.Vector3(lv.x * 0.6 + out.x, Math.max(lv.y * 0.3, 0) + out.y + 1, lv.z * 0.6 + out.z),
        angvel: { x: (Math.random() - 0.5) * 1.5, y: (Math.random() - 0.5) * 1.5, z: (Math.random() - 0.5) * 1.5 },
        gen: d.gen + 1,
      });
    }
    const n = this.debris.ensure(Math.min(8, 2 + cells));
    for (let s = 0; s < n; s++) {
      const sz = 0.3 + Math.random() * 0.8;
      this.debris.spawnSmall(
        _v2.set(t.x + (Math.random() - 0.5) * d.size.x * 0.6, t.y + (Math.random() - 0.3) * d.size.y * 0.5, t.z + (Math.random() - 0.5) * d.size.z * 0.6),
        _q.setFromEuler(_e.set(Math.random() * 6, Math.random() * 6, 0)),
        new THREE.Vector3(sz, sz * 0.5, sz * 0.8),
        { material: b.mat, color: _c.set(b.mat.debris ?? 0x999999), vel: new THREE.Vector3((Math.random() - 0.5) * 8, 2 + Math.random() * 5, (Math.random() - 0.5) * 8), gen: 2 },
      );
    }
    fx.dust(at ?? pos, Math.min(10, d.halfMax * 1.6), 10);
  }

  queueExplosion(p) {
    if (p && !p.wrecked && !this.explosions.includes(p)) this.explosions.push(p);
  }

  spawnCar(pos, yaw = 0, color, variant) {
    const y = this.game.world?.groundHeightAt?.(pos.x, pos.z) ?? 0;
    return this.props.create('car', { x: pos.x, y, z: pos.z }, yaw, { color, variant, awake: true });
  }

  // ------------------------------------------------------------------ grabbing

  findGrabbable(pos, radius = 3) {
    let best = null,
      bd = Infinity;
    const consider = (obj, t, half, mass, kind) => {
      const dist = Math.hypot(t.x - pos.x, t.y - pos.y, t.z - pos.z) - half * 0.6;
      if (dist > radius || dist >= bd) return;
      bd = dist;
      best = { obj, entry: obj.entry, body: obj.entry.body, collider: obj.entry.collider, mass, mesh: obj.mesh ?? null, kind };
    };
    for (const p of this.props.list) {
      if (p.removed || p.grabbed) continue;
      consider(p, p.fixed ? p.basePos : p.body.translation(), p.halfMax, p.mass, p.type);
    }
    for (const d of this.debris.live) {
      if (!d || d.removed || d.grabbed) continue;
      if (d.big && (d.halfMax > 6 || d.mass > 400000)) continue;
      consider(d, d.entry.body.translation(), d.halfMax, d.mass, d.big ? 'chunk' : 'debris');
    }
    return best;
  }

  grab(item) {
    const obj = item?.obj;
    if (!obj || obj.removed) return null;
    if (obj.kind === 'prop' && obj.fixed) this.props.snap(obj, null, 0);
    obj.entry.body.setBodyType(this.game.R.RigidBodyType.KinematicPositionBased, true);
    obj.grabbed = true;
    return { setTransform: (pos, quat) => this.holdAt(item, pos, quat) };
  }

  holdAt(item, pos, quat) {
    const obj = item?.obj;
    if (!obj || obj.removed) return;
    const body = obj.entry.body;
    if (!body.isKinematic()) {
      body.setBodyType(this.game.R.RigidBodyType.KinematicPositionBased, true);
      obj.grabbed = true;
    }
    body.setNextKinematicTranslation({ x: pos.x, y: pos.y, z: pos.z });
    if (quat) body.setNextKinematicRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
  }

  release(item, velocity) {
    const obj = item?.obj;
    if (!obj || obj.removed) return;
    const body = obj.entry.body;
    obj.grabbed = false;
    body.setBodyType(this.game.R.RigidBodyType.Dynamic, true);
    if (velocity) body.setLinvel({ x: velocity.x, y: velocity.y, z: velocity.z }, true);
    body.enableCcd?.(true);
    body.wakeUp();
    obj.projectile = { until: this.game.time + 4 };
    obj.lastV?.set(velocity?.x ?? 0, velocity?.y ?? 0, velocity?.z ?? 0);
    obj.lastSpeed = velocity ? Math.hypot(velocity.x, velocity.y, velocity.z) : 0;
  }

  // ------------------------------------------------------------------ update

  update(dt) {
    this.frame++;
    const game = this.game;
    const now = game.time;

    // queued car explosions (never inside a damage pass)
    if (this.explosions.length) {
      for (const p of this.explosions.splice(0, 3)) {
        const pos = this.props.explodeCar(p);
        if (pos) game.damage(pos, 7, 1600, { kind: 'explosive', source: 'car', impulse: 9000 });
      }
    }

    // structural checks, two buildings a frame at most
    if (this.pendingIntegrity.size) {
      let k = 0;
      for (const b of [...this.pendingIntegrity]) {
        if (now - b.lastIntegrity < 0.12) continue;
        this.pendingIntegrity.delete(b);
        b.lastIntegrity = now;
        this._integrity(b);
        if (++k >= 2) break;
      }
    }

    // big-chunk impacts: sudden stops break slabs and hurt what they land on
    for (const d of this.debris.live) {
      if (!d || d.removed || d.grabbed) continue;
      const v = d.entry.body.linvel();
      if (d.big && now - d.born > 0.25) {
        const dv = Math.hypot(v.x - d.lastV.x, v.y - d.lastV.y, v.z - d.lastV.z);
        if (dv > 7 && d.lastSpeed > 6) {
          this.breakQueue.push(d);
          const power = Math.min(9000, (0.5 * d.mass * dv * dv) / JOULES_PER_POWER / 40);
          if (power > 150) {
            const t = d.entry.body.translation();
            this.chunkImpacts.push({ pos: new THREE.Vector3(t.x, t.y, t.z), r: Math.min(10, d.halfMax * 0.9), power });
          }
        }
      }
      d.lastV.set(v.x, v.y, v.z);
      d.lastSpeed = Math.hypot(v.x, v.y, v.z);
    }
    if (this.breakQueue.length) for (const d of this.breakQueue.splice(0, 6)) this.breakChunk(d);
    if (this.chunkImpacts.length) {
      for (const h of this.chunkImpacts.splice(0, 2)) {
        game.damage(h.pos, h.r, h.power, { kind: 'impact', source: 'collapse', impulse: h.power * 0.5, noFx: true });
        game.fx.dust(h.pos, h.r, 8);
        game.fx.shake(Math.min(0.6, h.power / 8000), 0.3);
      }
    }

    // rebuild dirty colliders, meshes (throttled) and merged tiles
    let rebuilt = 0;
    for (const b of this.buildings) {
      if (b.collidersDirty) b.rebuildColliders();
      if (b.meshDirty && rebuilt < 3 && now - b.lastRebuild > 0.05) {
        b.rebuildMesh(now);
        rebuilt++;
      }
    }
    for (const t of this.tiles.values()) if (t.dirty) this._buildTile(t);

    this.debris.update(dt);
    this.props.update(dt);

    // night: lit windows and street lamps
    const nf = game.world?.nightFactor ?? 0;
    if (Math.abs(nf - this._night) > 0.02) {
      this._night = nf;
      for (const m of Object.values(this.facadeMats)) m.emissiveIntensity = nf * 1.1;
      this.props.setNight(nf);
    }

    this.stats.debrisCount = this.debris.count;
    this.stats.props = this.props.list.length;
  }
}

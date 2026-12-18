import * as THREE from 'three';
import { G, ALL, groups } from '../core/Physics.js';
import { BUDGET, JOULES_PER_POWER, STYLES, kindOf } from './destruction/config.js';
import { createConcreteTexture, createFacadeMaterial } from './destruction/textures.js';
import { GeoBuilder } from './destruction/GeoBuilder.js';
import { DestructibleBuilding, greedyBoxes } from './destruction/DestructibleBuilding.js';
import { DebrisSystem } from './destruction/Debris.js';
import { PropSystem } from './destruction/Props.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _l = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _c = new THREE.Color();
const GREY = new THREE.Color(0.55, 0.54, 0.5);
const UP = new THREE.Vector3(0, 1, 0);

/**
 * Destruction — owned by the Destruction agent.
 *
 *   destruction.init()                       consume game.world.buildings; build destructible buildings + street props
 *   destruction.damageSphere(info)           every game.damage call lands here (buildings, props, debris)
 *   destruction.update(dt)                   impacts, collapses, rebuilds, debris budget / rubble, prop fx
 *   destruction.findGrabbable(pos, radius)   -> { entry, mass, mesh, kind, size, target } | null
 *   destruction.grab(item)                   -> handle { setTransform(pos, quat), position, quaternion, velocity, release(vel) }
 *   destruction.holdAt(item, pos, quat)      move a grabbed item (same as handle.setTransform)
 *   destruction.release(item, velocity)      throw; becomes a projectile (impact damage handled here)
 *   destruction.spawnCar(pos, yaw, color)    physical car prop (pos = ground point; yaw: forward = (sin yaw, 0, cos yaw))
 *   destruction.buildingAt(pos, margin)      -> DestructibleBuilding | null
 *   destruction.handlesProjectiles = true    thrown objects' impact damage is applied here
 *   destruction.stats                        { debrisCount, destroyedBuildings, rubble, props, cellsDestroyed, collapses }
 *
 * Buildings are 3D grids of ~3.5 m cells: damage removes cells (power vs material strength), spawns
 * debris, rebuilds the mesh and a greedy-box compound collider. A structural pass drops everything above
 * a floor that has lost too much support (or whose load's centre of mass overhangs it) as big chunks
 * which crush what they land on (progressive collapse).
 */
export class Destruction {
  constructor(game) {
    this.game = game;
    this.stats = { debrisCount: 0, destroyedBuildings: 0, rubble: 0, props: 0, cellsDestroyed: 0, collapses: 0 };
    this.handlesProjectiles = true;
    this.buildings = [];
    this.damaged = new Set();
    this.queue = [];
    this.explosions = [];
    this.timers = [];
    this.frame = 0;
    this._sfxT = {};
  }

  // ======================================================================== init

  init() {
    const game = this.game;
    this.budget = BUDGET[game.quality] ?? BUDGET.medium;
    this.group = new THREE.Group();
    this.group.name = 'destruction';
    game.scene.add(this.group);
    this.concreteTex = createConcreteTexture();
    this.facadeMats = {};
    for (const s of STYLES) this.facadeMats[s] = createFacadeMaterial(s);
    this.structMat = new THREE.MeshStandardMaterial({ map: this.concreteTex, vertexColors: true, roughness: 0.92, metalness: 0.02 });

    const descs = game.world?.buildings ?? [];
    this.buildings = descs.map((d, i) => new DestructibleBuilding(this, d, i));
    this._buildIntact();

    this.debris = new DebrisSystem(this);
    this.props = new PropSystem(this);
    this.props.populate(this.buildings);

    game.events.on('physics:collision', (e) => this._onCollision(e));
    this._updateStats();
  }

  /** One merged mesh per style for all intact buildings (2 draw calls per style). */
  _buildIntact() {
    this.intact = {};
    for (const style of STYLES) {
      const list = this.buildings.filter((b) => b.style === style);
      if (!list.length) continue;
      const gb = new GeoBuilder();
      for (const b of list) {
        const f0 = gb.vertCount(0),
          s0 = gb.vertCount(1);
        b.writeIntact(gb);
        b.intactRange = { style, f0, f1: gb.vertCount(0), s0, s1: gb.vertCount(1) };
      }
      const nf = gb.vertCount(0);
      for (const b of list) {
        b.intactRange.s0 += nf;
        b.intactRange.s1 += nf;
      }
      const mesh = new THREE.Mesh(gb.build(), [this.facadeMats[style], this.structMat]);
      mesh.castShadow = this.budget.shadows;
      mesh.receiveShadow = true;
      mesh.name = 'buildings-' + style;
      this.group.add(mesh);
      this.intact[style] = mesh;
    }
  }

  _hideIntact(b) {
    const r = b.intactRange;
    const mesh = r && this.intact[r.style];
    if (!mesh) return;
    const a = mesh.geometry.attributes.position;
    for (const [s, e] of [
      [r.f0, r.f1],
      [r.s0, r.s1],
    ])
      for (let v = s; v < e; v++) a.setXYZ(v, b.pos.x, b.pos.y, b.pos.z);
    a.needsUpdate = true;
  }

  _toDamaged(b) {
    if (b.state !== 'intact') return;
    b.state = 'damaged';
    b.meshDirty = true;
    b.needHide = true; // merged copy stays visible until the own mesh is built in update() (no flicker)
    this.damaged.add(b);
  }

  // ======================================================================== damage

  /** info = { center, radius, power, kind, direction?, fromHero?, shatter?, structural?, ultimate?, ignite?, gen? } */
  damageSphere(info) {
    if (!info || !info.center || !(info.power > 0)) return;
    const kind = kindOf(info.kind);
    const now = this.game.time;
    const c = info.center;
    let k = kind;
    if (info.shatter || info.ultimate || info.structural) {
      k = { ...kind };
      if (info.ultimate) k.debris = (k.debris ?? 1) * 0.7; // huge area: favour dust + rubble over bodies
    }
    const R = Math.max(info.radius, 0.5);
    let destroyedTotal = 0;
    for (const b of this.buildings) {
      if (b.alive <= 0) continue;
      const reach = R * k.radius * 1.6 + 1;
      const a = b.aabb;
      if (c.x < a.min.x - reach || c.x > a.max.x + reach || c.y < a.min.y - reach || c.y > a.max.y + reach || c.z < a.min.z - reach || c.z > a.max.z + reach) continue;
      b.toLocal(c, _l);
      const res = b.applyDamage(info, k, now, _l);
      // glass-shatter shockwaves break windows over a wider area
      if (info.shatter) this._shatterWindows(b, _l, R * 2.2, res.cracked);
      if (!res.changed && !res.destroyed.length) continue;
      this._toDamaged(b);
      if (k.ice) b.iceExpire = now + 12.2;
      if (res.cracked.length) this._glassFx(b, res.cracked, 40);
      if (res.destroyed.length) {
        destroyedTotal += res.destroyed.length;
        this._spawnCellDebris(b, res.destroyed, info, k, _l.clone());
      }
      // a hard hit at the base is a structural blow: check integrity right away
      if (info.structural && res.destroyed.length) b.lastIntegrity = -1;
      this.game.events.emit('building:damaged', { building: b.desc, destructible: b, cells: res.destroyed.length, info });
    }
    this.stats.cellsDestroyed += destroyedTotal;
    this._lastCellsDestroyed = destroyedTotal;
    this.props.damage(info, k);
    this._damageDebris(info, k);
    this._updateStats();
    // structural integrity immediately for big hits so ripped-out chunks exist right after this call
    if (destroyedTotal) for (const b of this.damaged) if (b.collidersDirty) b.rebuildColliders();
  }

  _shatterWindows(b, l, reach, out) {
    const { nx, ny, nz, cw, ch, cd } = b;
    const x0 = -b.w / 2,
      z0 = -b.d / 2;
    const j0 = Math.max(0, Math.floor((l.y - reach) / ch)),
      j1 = Math.min(ny - 1, Math.floor((l.y + reach) / ch));
    let n = 0;
    for (let j = j0; j <= j1; j++)
      for (let k = 0; k < nz; k++)
        for (let i = 0; i < nx; i++) {
          if (i > 0 && i < nx - 1 && k > 0 && k < nz - 1) continue;
          const c = b.idx(i, j, k);
          if (!b.solid[c] || b.flags[c] & 1) continue;
          const dx = x0 + (i + 0.5) * cw - l.x,
            dy = (j + 0.5) * ch - l.y,
            dz = z0 + (k + 0.5) * cd - l.z;
          if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
          b.flags[c] |= 1;
          out.push(c);
          b.meshDirty = true;
          if (++n > 200) return;
        }
  }

  /** Surface point of an exterior cell (world) and its outward normal. */
  _facadePoint(b, c, outP, outN) {
    b.cellCenterLocal(c, outP);
    const [i, , k] = b.cellIJK(c);
    let nx = 0,
      nz = 0;
    if (i === 0) (outP.x = -b.w / 2), (nx = -1);
    else if (i === b.nx - 1) (outP.x = b.w / 2), (nx = 1);
    if (k === 0) (outP.z = -b.d / 2), (nz = -1);
    else if (k === b.nz - 1) (outP.z = b.d / 2), (nz = 1);
    b.toWorld(outP.x, outP.y, outP.z, outP);
    b.dirToWorld(nx, 0, nz, outN);
    if (outN.lengthSq() < 0.01) outN.set(0, 1, 0);
    return outN.normalize();
  }

  _glassFx(b, cells, limit) {
    const fx = this.game.fx;
    const per = Math.max(2, Math.round((3 + 10 * b.mat.glass) * this.budget.glass));
    const step = Math.max(1, Math.ceil(cells.length / limit));
    for (let n = 0; n < cells.length; n += step) {
      this._facadePoint(b, cells[n], _v, _v2);
      fx.burst(_v, { count: per, color: n & 1 ? 0xd8f0ff : 0x9fd2ff, speed: 7, life: 1.8, size: 0.16, dir: _v2.set(_v2.x, 0.15, _v2.z), spread: 0.9 });
    }
    this._sfx('glass', _v, Math.min(1, 0.4 + cells.length * 0.05));
  }

  _sfx(name, pos, volume = 1, pitch) {
    const now = this.game.time;
    if ((this._sfxT[name] ?? -1) > now - 0.08) return;
    this._sfxT[name] = now;
    this.game.audio?.play?.(name, { position: pos?.clone ? pos.clone() : pos, volume, pitch });
  }

  /** Turn destroyed cells into debris bodies (nearest first), dust and rubble. */
  _spawnCellDebris(b, cells, info, kind, localC) {
    const game = this.game;
    const fx = game.fx;
    const now = game.time;
    const gen = (info.gen ?? 0) + 1;
    const sorted = cells
      .map((c) => {
        b.cellCenterLocal(c, _v);
        return { c, d: _v.distanceTo(localC) };
      })
      .sort((a, b2) => a.d - b2.d);
    let per = this.budget.chunksPerCell * kind.debris;
    if (cells.length > 40) per = Math.min(per, 1);
    const want = Math.min(Math.ceil(sorted.length * per), this.budget.debris * 0.6);
    let avail = this.debris.ensure(want);
    const R = Math.max(info.radius * kind.radius, 1);
    const dirBias = info.direction;
    const base = Math.min(28, 3 + Math.sqrt(info.power) * 0.12) * kind.speed;
    const col = _c.copy(b.color).lerp(GREY, 0.55);
    const glassCells = [];
    let rubbleBudget = 40;
    const wc = new THREE.Vector3();
    for (const { c, d } of sorted) {
      b.cellCenterLocal(c, wc);
      b.toWorld(wc.x, wc.y, wc.z, wc);
      if (b.isExterior(c)) glassCells.push(c);
      const fall = Math.max(0.3, 1 - d / (R + 2));
      let n = Math.floor(per) + (Math.random() < per - Math.floor(per) ? 1 : 0);
      if (n > avail) n = avail;
      for (let m = 0; m < n; m++) {
        const big = Math.min(b.cw, b.cd);
        const a = (0.45 + Math.random() * 0.5) * big * 0.55,
          h2 = (0.4 + Math.random() * 0.5) * b.ch * 0.45,
          t = 0.25 + Math.random() * 0.35;
        const size = new THREE.Vector3(a, h2, t);
        _q.setFromAxisAngle(_v3.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(), Math.random() * Math.PI);
        const p = _v2.set(wc.x + (Math.random() - 0.5) * b.cw * 0.6, wc.y + (Math.random() - 0.5) * b.ch * 0.6, wc.z + (Math.random() - 0.5) * b.cd * 0.6);
        const dir = _v.copy(p).sub(info.center);
        if (dir.lengthSq() < 1e-4) dir.set(Math.random() - 0.5, 0.5, Math.random() - 0.5);
        dir.normalize();
        if (dirBias) dir.addScaledVector(dirBias, 0.8).normalize();
        dir.y += 0.25;
        const spd = base * fall * (0.6 + Math.random() * 0.6);
        const vel = dir.normalize().multiplyScalar(spd);
        const angvel = { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 6, z: (Math.random() - 0.5) * 6 };
        const dcol = col.clone().multiplyScalar(0.8 + Math.random() * 0.35);
        if (b.scorch[c] > 0.2) dcol.lerp(_c.setRGB(0.06, 0.05, 0.05), b.scorch[c] * 0.7);
        const dd = this.debris.spawnSmall(p, _q, size, { material: b.mat, color: dcol, vel, angvel, gen, ccd: spd > 20 });
        if (dd) avail--;
      }
      if (n === 0 && rubbleBudget > 0) {
        // no body budget: drop rubble at the foot of the building below this cell
        rubbleBudget -= 2;
        const gy = this._groundY(wc.x, wc.z, b.pos.y);
        this.debris.rubblePile(_v.set(wc.x, gy, wc.z), b.cw * 0.5, b.cd * 0.5, 12, col, 2);
      }
    }
    // fx
    const q = game.quality === 'low' ? 0.5 : 1;
    const cnt = Math.min(cells.length, 12);
    for (let i = 0; i < cnt; i++) {
      const s = sorted[Math.floor((i / cnt) * sorted.length)];
      b.cellCenterLocal(s.c, _v);
      b.toWorld(_v.x, _v.y, _v.z, _v);
      fx.burst(_v, { count: Math.round(10 * q), color: kind.glow ?? 0xb8b0a0, speed: base * 0.8, life: 0.9, size: 0.35, gravity: 9.81 });
    }
    fx.dust(info.center, Math.min(3 + Math.sqrt(cells.length) * 2.5, 18), Math.round(Math.min(4 + cells.length / 2, 14) * q));
    if (glassCells.length) this._glassFx(b, glassCells, 30);
    if (cells.length > 6) fx.shake(Math.min(0.8, 0.1 + cells.length / 100) * this._camFalloff(info.center, 250), 0.35);
    this._sfx('crumble', info.center, Math.min(1, 0.35 + cells.length * 0.04), cells.length > 20 ? 0.7 : 1);
    void now;
  }

  _camFalloff(p, range) {
    const d = this.game.camera.position.distanceTo(p);
    return Math.max(0, 1 - d / range);
  }

  _groundY(x, z, fallback = 0) {
    const W = this.game.world;
    if (typeof W?.groundHeightAt === 'function') return W.groundHeightAt(x, z);
    return fallback;
  }

  /** Damage existing debris: strong hits break big chunks / split small ones. */
  _damageDebris(info, kind) {
    const c = info.center;
    const R = Math.max(info.radius * kind.radius, 0.5);
    const list = this.debris.live.slice();
    for (const d of list) {
      if (d.removed || d.grabbed) continue;
      const t = d.entry.body.translation();
      const dist = Math.hypot(t.x - c.x, t.y - c.y, t.z - c.z) - d.halfMax;
      if (dist > R) continue;
      const p = info.power * kind.mult * (1 - Math.max(dist, 0) / R);
      const strength = d.material?.strength ?? 600;
      if (d.big && p > strength * 1.5) this.breakChunk(d, null);
      else if (!d.big && d.halfMax > 0.6 && p > strength * 3) this._splitSmall(d);
    }
  }

  _splitSmall(d) {
    d.keep = true;
    const ok = this.debris.ensure(2) >= 2;
    d.keep = false;
    if (!ok || d.removed) return;
    const body = d.entry.body;
    const t = body.translation(),
      r = body.rotation(),
      v = body.linvel();
    const q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const s = d.size;
    const axis = s.x >= s.y && s.x >= s.z ? 0 : s.y >= s.z ? 1 : 2;
    const half = s.clone();
    half.setComponent(axis, s.getComponent(axis) / 2);
    const color = d.color.clone();
    const gen = d.gen + 1;
    this.debris.remove(d);
    for (const sign of [-1, 1]) {
      const off = new THREE.Vector3().setComponent(axis, (sign * s.getComponent(axis)) / 4).applyQuaternion(q);
      const vel = new THREE.Vector3(v.x, v.y, v.z).addScaledVector(off.clone().normalize(), 3);
      this.debris.spawnSmall(new THREE.Vector3(t.x, t.y, t.z).add(off), q, half.clone().multiplyScalar(0.97), { material: d.material, color, vel, gen });
    }
  }

  // ======================================================================== structure / collapse

  _collapse(b, r) {
    const game = this.game;
    const fx = game.fx;
    const now = game.time;
    const { falling, crushed, level, tilt } = r;
    const col = _c.copy(b.color).lerp(GREY, 0.5).clone();

    // crushed floor: dust and rubble
    if (crushed.length) {
      b.removeCells(crushed);
      const n = Math.min(crushed.length, 10);
      for (let i = 0; i < n; i++) {
        const c = crushed[Math.floor((i / n) * crushed.length)];
        b.cellCenterLocal(c, _v);
        b.toWorld(_v.x, _v.y, _v.z, _v);
        fx.dust(_v, Math.max(b.cw, b.ch) * 1.6, game.quality === 'low' ? 2 : 4);
        if (i % 2 === 0) this.debris.rubblePile(_v2.set(_v.x, this._groundY(_v.x, _v.z, b.pos.y), _v.z), b.cw * 0.6, b.cd * 0.6, 20, col, 2);
      }
    }

    let spawned = 0;
    if (falling.length) {
      const mask = new Uint8Array(b.N);
      for (const c of falling) mask[c] = 1;
      b.removeCells(falling);
      const room = Math.max(4, this.budget.bigChunks - Math.floor(this.debris.bigCount * 0.5));
      let m = 1;
      while (m < 8 && falling.length / (m * m * m) > room) m++;
      let boxes = greedyBoxes(mask, b.nx, b.ny, b.nz, m, m);
      while (boxes.length > room * 1.4 && m < 10) boxes = greedyBoxes(mask, b.nx, b.ny, b.nz, ++m, m);
      boxes.sort((a, c) => a[1] - c[1]);
      const avail = this.debris.ensure(boxes.length, true);

      // rigid rotation seed for toppling: omega about pivot on the failed floor's edge
      const omega = new THREE.Vector3();
      const pivot = new THREE.Vector3();
      if (tilt && level >= 0) {
        const tw = b.dirToWorld(tilt.x, 0, tilt.z, new THREE.Vector3()).normalize();
        omega.set(tw.z, 0, -tw.x).multiplyScalar(tilt.weak ? 0.12 : 0.35);
        b.toWorld((tilt.x * b.w) / 2, (level + 1) * b.ch, (tilt.z * b.d) / 2, pivot);
      } else {
        omega.set((Math.random() - 0.5) * 0.08, 0, (Math.random() - 0.5) * 0.08);
        b.toWorld(0, (Math.max(level, 0) + 1) * b.ch, 0, pivot);
      }
      const quat = new THREE.Quaternion(b.quat.x, b.quat.y, b.quat.z, b.quat.w);
      for (let n = 0; n < boxes.length; n++) {
        const [i0, j0, k0, i1, j1, k1] = boxes[n];
        const lx = -b.w / 2 + ((i0 + i1 + 1) / 2) * b.cw,
          ly = ((j0 + j1 + 1) / 2) * b.ch,
          lz = -b.d / 2 + ((k0 + k1 + 1) / 2) * b.cd;
        const pos = b.toWorld(lx, ly, lz, new THREE.Vector3());
        if (n < avail) {
          const vel = new THREE.Vector3().crossVectors(omega, _v.copy(pos).sub(pivot));
          vel.y -= 0.5;
          const d = this.debris.spawnBig(b, boxes[n], pos, quat, { vel, angvel: { x: omega.x, y: omega.y, z: omega.z }, gen: 1 });
          if (d) spawned++;
        } else {
          const sx = (i1 - i0 + 1) * b.cw,
            sy = (j1 - j0 + 1) * b.ch,
            sz = (k1 - k0 + 1) * b.cd;
          this.debris.rubblePile(_v.set(pos.x, this._groundY(pos.x, pos.z, b.pos.y), pos.z), sx * 0.6, sz * 0.6, sx * sy * sz * 0.3, col);
          fx.dust(_v.set(pos.x, b.pos.y + 2, pos.z), Math.min(Math.max(sx, sz), 14), 3);
        }
      }
    }

    // fx: dust ring at the failed floor + at street level, rumble, shake
    const ringY = level >= 0 ? (level + 0.5) * b.ch : b.h * 0.5;
    const ring = game.quality === 'low' ? 6 : 10;
    for (let i = 0; i < ring; i++) {
      const a = (i / ring) * Math.PI * 2;
      b.toWorld((Math.cos(a) * b.w) / 2, ringY, (Math.sin(a) * b.d) / 2, _v);
      fx.dust(_v, Math.max(b.cw, b.ch) * 2, 2);
      b.toWorld((Math.cos(a) * b.w) / 1.6, 1, (Math.sin(a) * b.d) / 1.6, _v);
      fx.dust(_v, Math.max(b.w, b.d) * 0.4, 2);
    }
    const mag = Math.min(1.6, 0.4 + falling.length / 150) * this._camFalloff(b.center, 500);
    fx.shake(mag, 1.4);
    this._sfx('crumble', b.center, 1, 0.55);
    this.stats.collapses++;
    this._checkDestroyed(b);
    game.events.emit('building:collapsed', { building: b.desc, destructible: b, falling: falling.length, chunks: spawned, level });
    void now;
  }

  _checkDestroyed(b) {
    if (!b.counted && b.alive < b.N * 0.15) {
      b.counted = true;
      this.stats.destroyedBuildings++;
      this.game.events.emit('building:destroyed', { building: b.desc, destructible: b });
    }
  }

  /** Break a big chunk: split into up to 8 sub-blocks, or into small debris + rubble. quiet = settle into rubble. */
  breakChunk(d, vel, quiet = false) {
    if (d.removed) return;
    if (quiet) {
      this.debris.freeze(d);
      return;
    }
    const body = d.entry.body;
    const t = body.translation(),
      r = body.rotation();
    const v = vel ?? body.linvel();
    const q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const tp = new THREE.Vector3(t.x, t.y, t.z);
    const b = d.building;
    const [i0, j0, k0, i1, j1, k1] = d.box;
    const ni = i1 - i0 + 1,
      nj = j1 - j0 + 1,
      nk = k1 - k0 + 1;
    const gen = d.gen + 1;
    const col = d.color.clone().lerp(GREY, 0.5);
    this.debris.remove(d);
    const fx = this.game.fx;
    fx.dust(tp, Math.min(Math.max(d.size.x, d.size.z) * 0.8, 14), this.game.quality === 'low' ? 3 : 5);
    this._sfx('crumble', tp, 0.8, 0.8);
    const vv = new THREE.Vector3(v.x, v.y, v.z).multiplyScalar(0.5);
    if (Math.max(ni, nj, nk) > 1) {
      const split = (a0, n) => (n > 1 ? [[a0, a0 + Math.floor(n / 2) - 1], [a0 + Math.floor(n / 2), a0 + n - 1]] : [[a0, a0]]);
      const kids = [];
      for (const [x0, x1] of split(i0, ni)) for (const [y0, y1] of split(j0, nj)) for (const [z0, z1] of split(k0, nk)) kids.push([x0, y0, z0, x1, y1, z1]);
      const avail = this.debris.ensure(kids.length, true);
      const pc = new THREE.Vector3(-b.w / 2 + ((i0 + i1 + 1) / 2) * b.cw, ((j0 + j1 + 1) / 2) * b.ch, -b.d / 2 + ((k0 + k1 + 1) / 2) * b.cd);
      kids.forEach((box, n) => {
        const cc = new THREE.Vector3(-b.w / 2 + ((box[0] + box[3] + 1) / 2) * b.cw, ((box[1] + box[4] + 1) / 2) * b.ch, -b.d / 2 + ((box[2] + box[5] + 1) / 2) * b.cd);
        const off = cc.sub(pc).applyQuaternion(q);
        const pos = tp.clone().add(off);
        if (n < avail) {
          const kv = vv.clone().addScaledVector(off.clone().normalize(), 1.5 + Math.random() * 1.5);
          this.debris.spawnBig(b, box, pos, q, { vel: kv, angvel: { x: (Math.random() - 0.5) * 1.2, y: (Math.random() - 0.5) * 0.6, z: (Math.random() - 0.5) * 1.2 }, gen });
        } else {
          const sx = (box[3] - box[0] + 1) * b.cw,
            sz = (box[5] - box[2] + 1) * b.cd;
          this.debris.rubblePile(_v.set(pos.x, Math.max(this._groundY(pos.x, pos.z, 0), pos.y - (box[4] - box[1] + 1) * b.ch * 0.5), pos.z), sx * 0.5, sz * 0.5, sx * sz * 2, col);
        }
      });
      return;
    }
    // single cell -> a handful of small chunks + rubble
    const n = this.debris.ensure(this.game.quality === 'low' ? 2 : 4);
    for (let i = 0; i < n; i++) {
      const size = new THREE.Vector3(0.8 + Math.random() * 1.2, 0.3 + Math.random() * 0.4, 0.6 + Math.random() * 1);
      _q.setFromAxisAngle(_v3.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(), Math.random() * 3);
      const p = _v2.set(t.x + (Math.random() - 0.5) * d.size.x * 0.6, t.y + (Math.random() - 0.5) * d.size.y * 0.6, t.z + (Math.random() - 0.5) * d.size.z * 0.6);
      const kv = vv.clone().add(_v.set((Math.random() - 0.5) * 6, Math.random() * 3, (Math.random() - 0.5) * 6));
      this.debris.spawnSmall(p, _q, size, { material: b.mat, color: col.clone().multiplyScalar(0.8 + Math.random() * 0.3), vel: kv, gen });
    }
    this.debris.rubblePile(_v.set(t.x, Math.max(this._groundY(t.x, t.z, 0), t.y - d.size.y * 0.5), t.z), d.size.x * 0.45, d.size.z * 0.45, d.size.x * d.size.y * d.size.z * 0.5, col, 4);
  }

  // ======================================================================== impacts / projectiles

  /** Building whose (expanded) footprint contains p. */
  buildingAt(p, margin = 0.5) {
    for (const b of this.buildings) {
      if (b.alive <= 0) continue;
      const a = b.aabb;
      if (p.x < a.min.x - margin || p.x > a.max.x + margin || p.z < a.min.z - margin || p.z > a.max.z + margin || p.y < a.min.y - margin || p.y > a.max.y + margin) continue;
      b.toLocal(p, _l);
      if (Math.abs(_l.x) < b.w / 2 + margin && Math.abs(_l.z) < b.d / 2 + margin && _l.y < b.h + margin) return b;
    }
    return null;
  }

  _detectImpacts() {
    const now = this.game.time;
    const list = this.debris.live;
    for (let i = list.length - 1; i >= 0; i--) this._impactCheck(list[i], now);
    const props = this.props.list;
    for (let i = props.length - 1; i >= 0; i--) {
      const p = props[i];
      if (p && !p.fixed) this._impactCheck(p, now);
    }
  }

  _impactCheck(o, now) {
    if (!o || o.removed || o.grabbed) return;
    const body = o.entry.body;
    if (body.isSleeping()) {
      o.lastSpeed = 0;
      return;
    }
    const v = body.linvel();
    const s = Math.hypot(v.x, v.y, v.z);
    const prev = o.lastSpeed;
    if (o.projectile && o.projectile.until < now) {
      o.projectile = null;
      body.enableCcd(false);
    }
    if (prev > 7 && prev - s > Math.max(5, prev * 0.35)) this._onImpact(o, prev, s, o.lastV.clone());
    if (!o.removed) {
      o.lastV.set(v.x, v.y, v.z);
      o.lastSpeed = s;
    }
  }

  _onImpact(o, prev, cur, lastV) {
    const body = o.entry.body;
    const E = 0.5 * o.mass * (prev * prev - cur * cur);
    const power = E / JOULES_PER_POWER;
    const t = body.translation();
    const dir = lastV.clone().normalize();
    const contact = new THREE.Vector3(t.x, t.y, t.z).addScaledVector(dir, o.halfMax * 0.8);
    const b = this.buildingAt(contact, 1.2);
    const thrown = o.projectile;
    if (o.big) {
      if (power > 120) {
        const pw = Math.min(power, 15000);
        this.queue.push({ center: contact, radius: Math.max(2.5, o.halfMax), power: pw, opts: { kind: 'impact', impulse: pw * 0.25, direction: dir, gen: o.gen, source: 'collapse' } });
      }
      this.breakChunk(o, lastV);
      return;
    }
    if ((thrown || prev > 15) && power > 120 && (b || thrown) && (o.gen ?? 0) < 3) {
      const pw = Math.min(power, 25000);
      const item = {
        center: contact,
        radius: THREE.MathUtils.clamp(o.halfMax * 1.3, 1.5, 4.5),
        power: pw,
        opts: { kind: 'impact', fromHero: !!thrown?.fromHero, impulse: pw * 0.35, direction: dir, gen: (o.gen ?? 0) + 1, source: 'projectile' },
      };
      if (b && thrown) {
        // punch through: keep most of the momentum if the wall gave way
        item.after = (destroyed) => {
          if (destroyed > 0 && !o.removed && o.entry.body.isDynamic()) {
            const k = 0.6;
            o.entry.body.setLinvel({ x: lastV.x * k, y: lastV.y * k, z: lastV.z * k }, true);
            o.lastV.copy(lastV).multiplyScalar(k);
            o.lastSpeed = o.lastV.length();
          }
        };
        if (pw > 2000) this.game.hitStop?.(0.05, 0.1);
      }
      this.queue.push(item);
    }
    if (o.kind === 'prop' && power > 50) this.props.hit(o, power * 0.5, dir.clone().negate(), { kind: 'impact' });
  }

  queueExplosion(p) {
    if (p.exploding || p.wrecked) return;
    p.exploding = true;
    this.explosions.push(p);
  }

  _onCollision({ h1, h2 }) {
    const by = this.game.physics.byHandle;
    const a = by.get(h1),
      b = by.get(h2);
    for (const [s, o] of [
      [a, b],
      [b, a],
    ]) {
      const p = s?.prop;
      if (!p || !p.fixed || !p.def.snapMomentum) continue;
      const body = o?.entry?.body;
      if (!body) continue;
      const src = o.prop ?? o.debris;
      let speed = src?.lastSpeed;
      if (speed == null) {
        const v = body.linvel();
        speed = Math.hypot(v.x, v.y, v.z);
      }
      const mom = body.mass() * speed;
      if (mom > p.def.snapMomentum) {
        const v = src?.lastV ?? body.linvel();
        const dir = new THREE.Vector3(v.x, 0.2, v.z).normalize();
        this.props.snap(p, dir, mom * 1.5);
      }
    }
  }

  // ======================================================================== grab & throw

  _item(o) {
    if (!o.proxy) o.proxy = new THREE.Object3D();
    const t = o.fixed ? o.basePos : o.entry.body.translation();
    const r = o.entry.body.rotation();
    o.proxy.position.set(t.x, t.y, t.z);
    o.proxy.quaternion.set(r.x, r.y, r.z, r.w);
    const kind = o.kind === 'prop' ? (o.type === 'lamp' ? 'lamppost' : o.type === 'tlight' ? 'trafficlight' : o.type) : o.big ? 'chunk' : 'debris';
    const size = o.size ?? new THREE.Vector3(o.def.half[0] * 2, o.def.half[1] * 2, o.def.half[2] * 2);
    return { entry: o.entry, body: o.entry.body, collider: o.entry.collider, mass: o.mass, mesh: o.proxy, kind, size, target: o };
  }

  /** Nearest liftable prop / debris within radius. */
  findGrabbable(pos, radius = 3) {
    let best = null,
      bd = Infinity;
    const test = (o, t) => {
      if (!o || o.removed || o.grabbed) return;
      const d = Math.hypot(t.x - pos.x, t.y - pos.y, t.z - pos.z) - o.halfMax * 0.6;
      if (d < radius && d < bd) {
        bd = d;
        best = o;
      }
    };
    for (const p of this.props.list) test(p, p.fixed ? p.basePos : p.entry.body.translation());
    for (const d of this.debris.live) test(d, d.entry.body.translation());
    // thugs / robots from the NPC system compete on distance
    let npcItem = null;
    try {
      npcItem = this.game.npcs?.findGrabbable?.(pos, radius) ?? null;
    } catch {
      npcItem = null;
    }
    if (npcItem?.npc) {
      const e = npcItem.npc;
      const t = e.ragdoll && e.body ? e.body.translation() : (e.position ?? e.body?.translation());
      const d = t ? Math.hypot(t.x - pos.x, t.y - pos.y, t.z - pos.z) : Infinity;
      if (d <= bd) return npcItem;
    }
    return best ? this._item(best) : null;
  }

  _npcHandle(item) {
    const e = item.npc;
    if (e._destrHandle && e.grabbed) return e._destrHandle;
    const ok = this.game.npcs?.grab?.(item);
    if (ok === false) return null;
    const self = this;
    const h = {
      item,
      npc: e,
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      _t: this.game.time,
      setTransform(pos, quat) {
        const now = self.game.time;
        const dt = now - this._t;
        if (dt > 1e-4 && e.holdPosition) {
          this.velocity.copy(pos).sub(this.position).divideScalar(dt);
          this._t = now;
        }
        this.position.copy(pos);
        if (quat) this.quaternion.copy(quat);
        e.holdPosition = (e.holdPosition ?? new THREE.Vector3()).copy(pos);
      },
      release(vel) {
        self.release(item, vel);
      },
    };
    e._destrHandle = h;
    return h;
  }

  _target(item) {
    return item?.target ?? item?.entry?.userData?.prop ?? item?.entry?.userData?.debris ?? null;
  }

  /** Lift: body becomes kinematic. Returns handle { setTransform(pos, quat), position, quaternion, velocity, release(vel) }. */
  grab(item) {
    if (item?.npc) return this._npcHandle(item);
    const o = this._target(item);
    if (!o || o.removed) return null;
    if (o.grabHandle && o.grabbed) return o.grabHandle;
    const R = this.game.R;
    if (o.kind === 'prop' && o.fixed) this.props.snap(o, null, 0);
    const body = o.entry.body;
    body.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
    body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    const mem = o.kind === 'prop' ? G.PROP : G.DEBRIS;
    o.entry.collider.setCollisionGroups(groups(mem, ALL & ~G.HERO));
    o.grabbed = true;
    o.projectile = null;
    o.entry.forceSync = true;
    const t = body.translation(),
      r = body.rotation();
    const self = this;
    const handle = {
      item,
      target: o,
      position: new THREE.Vector3(t.x, t.y, t.z),
      quaternion: new THREE.Quaternion(r.x, r.y, r.z, r.w),
      velocity: new THREE.Vector3(),
      _t: this.game.time,
      setTransform(pos, quat) {
        if (o.removed || !o.grabbed) return;
        const now = self.game.time;
        const dt = now - this._t;
        if (dt > 1e-4) {
          this.velocity.copy(pos).sub(this.position).divideScalar(dt);
          this._t = now;
        }
        this.position.copy(pos);
        body.setNextKinematicTranslation({ x: pos.x, y: pos.y, z: pos.z });
        if (quat) {
          this.quaternion.copy(quat);
          body.setNextKinematicRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
        }
        if (o.proxy) {
          o.proxy.position.copy(pos);
          if (quat) o.proxy.quaternion.copy(quat);
        }
      },
      release(vel) {
        self.release(item, vel);
      },
    };
    o.grabHandle = handle;
    return handle;
  }

  /** Move a grabbed item (Paragon-style API). Grabs it first if needed. */
  holdAt(item, pos, quat) {
    if (item?.npc) {
      this._npcHandle(item)?.setTransform(pos, quat);
      return;
    }
    const o = this._target(item);
    if (!o || o.removed) return;
    const h = o.grabbed && o.grabHandle ? o.grabHandle : this.grab(item);
    h?.setTransform(pos, quat);
  }

  /** Throw / drop: back to dynamic with velocity; fast throws get CCD and become projectiles. */
  release(item, velocity) {
    if (item?.npc) {
      const e = item.npc;
      const v = velocity ?? e._destrHandle?.velocity;
      e.holdPosition = null;
      e._destrHandle = null;
      this.game.npcs?.release?.(item, v);
      return;
    }
    const o = this._target(item);
    if (!o || o.removed || !o.grabbed) return;
    const R = this.game.R;
    const body = o.entry.body;
    const v = velocity ?? o.grabHandle?.velocity ?? new THREE.Vector3();
    body.setBodyType(R.RigidBodyType.Dynamic, true);
    body.setLinvel({ x: v.x, y: v.y, z: v.z }, true);
    const s = Math.hypot(v.x, v.y, v.z);
    if (s > 10) body.enableCcd(true);
    body.wakeUp();
    o.grabbed = false;
    o.entry.forceSync = false;
    o.grabHandle = null;
    o.born = this.game.time;
    o.lastV.set(v.x, v.y, v.z);
    o.lastSpeed = s;
    if (s > 6) o.projectile = { until: this.game.time + 6, fromHero: true };
    const mem = o.kind === 'prop' ? G.PROP : G.DEBRIS;
    const col = o.entry.collider;
    this.timers.push({ t: this.game.time + 0.4, fn: () => !o.removed && !o.grabbed && col.setCollisionGroups(groups(mem)) });
  }

  // ======================================================================== props API

  /** Physical car for NPC traffic. pos = ground point (or body centre); yaw: forward = (sin yaw, 0, cos yaw). */
  spawnCar(position, rotationY = 0, color) {
    const W = this.game.world;
    const gy = typeof W?.groundHeightAt === 'function' ? W.groundHeightAt(position.x, position.z) : Math.max(0, (position.y ?? 0) - 0.72);
    const p = this.props.create('car', { x: position.x, y: gy, z: position.z }, rotationY - Math.PI / 2, { color, awake: true });
    if (p) p.gen = 0;
    return p;
  }

  removeProp(p) {
    this.props.remove(p);
  }

  // ======================================================================== update

  update(dt) {
    const game = this.game;
    const now = game.time;
    this.frame++;
    if (this.frame === 2) this.props.snapToGround();

    for (let i = this.timers.length - 1; i >= 0; i--) {
      if (this.timers[i].t <= now) {
        const t = this.timers[i];
        this.timers.splice(i, 1);
        t.fn();
      }
    }

    this._detectImpacts();

    // car explosions -> area damage
    for (const p of this.explosions.splice(0)) {
      p.exploding = false;
      const pos = this.props.explodeCar(p);
      if (pos) this.queue.push({ center: pos, radius: 8, power: 2600, opts: { kind: 'explosive', impulse: 7000, gen: (p.gen ?? 0) + 1, source: 'car' } });
    }

    // queued impact / explosion damage (bounded per frame)
    let n = 0;
    while (this.queue.length && n++ < 6) {
      const it = this.queue.shift();
      const before = this.stats.cellsDestroyed;
      game.damage(it.center, it.radius, it.power, it.opts);
      it.after?.(this.stats.cellsDestroyed - before);
    }

    // damaged buildings: integrity -> colliders -> mesh
    let rebuilds = 0;
    for (const b of this.damaged) {
      if (b.integrityDirty && now - b.lastIntegrity > 0.15) {
        b.integrityDirty = false;
        b.lastIntegrity = now;
        const r = b.checkIntegrity();
        if (r) this._collapse(b, r);
        this._checkDestroyed(b);
      }
      if (b.collidersDirty) b.rebuildColliders();
      if (b.iceExpire && now > b.iceExpire) {
        b.iceExpire = 0;
        b.meshDirty = true;
      }
      if (b.meshDirty && now - b.lastRebuild > 0.06 && (rebuilds < 2 || b.needHide)) {
        rebuilds++;
        b.rebuildMesh(now);
        if (b.needHide) {
          b.needHide = false;
          this._hideIntact(b);
        }
      }
      if (b.alive <= 0 && !b.disposed) {
        b.disposed = true;
        b.dispose();
      }
    }

    this.debris.update(dt);
    this.props.update(dt);

    const nf = game.world?.nightFactor ?? 0;
    if (nf !== this._nf) {
      this._nf = nf;
      for (const s of STYLES) this.facadeMats[s].emissiveIntensity = nf * 1.4;
      this.props.setNight(nf);
    }
    this._updateStats();
  }

  _updateStats() {
    const s = this.stats;
    s.debrisCount = this.debris?.count ?? 0;
    s.bigChunks = this.debris?.bigCount ?? 0;
    s.rubble = this.debris?.rubbleCount ?? 0;
    s.props = this.props?.list.length ?? 0;
    s.damagedBuildings = this.damaged.size;
    s.buildings = this.buildings.length;
  }
}

void UP;

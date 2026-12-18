import * as THREE from 'three';
import { G } from '../core/Physics.js';

/**
 * Navigation data derived (defensively) from whatever the City exposes:
 *   city.roads = [{a, b, width, lanes}]   or  city.roadGraph = {nodes, edges}
 *   city.sidewalkPoints = [Vector3 | {x,z} | [x,z]]
 *   city.isWater(x, z), city.bounds, city.spawnPoint
 * Fallbacks: a rectangular ring road around the spawn, and ground-probed wander points.
 *
 *   nav.roads       [{ax,az,bx,bz,dx,dz,len,width,lanesPerDir,laneW, endA:[], endB:[]}]
 *   nav.walk        Float32Array of x,y,z walk points ; nav.walkCount
 *   nav.randomWalkPoint(cx, cz, minR, maxR, out) -> bool
 *   nav.nearWalkPoint(x, z, minR, maxR, headingX, headingZ, out) -> bool   (prefers forward continuity)
 *   nav.randomRoadNear(cx, cz, minR, maxR) -> road index or -1
 *   nav.groundY(x, z, fromY)
 */
const CELL = 40;
const _o = new THREE.Vector3();
const _d = new THREE.Vector3(0, -1, 0);

function px(p) {
  if (!p) return 0;
  if (Array.isArray(p) || ArrayBuffer.isView(p)) return p[0];
  return p.x ?? 0;
}
function pz(p) {
  if (!p) return 0;
  if (Array.isArray(p) || ArrayBuffer.isView(p)) return p.length >= 3 ? p[2] : p[1];
  return p.z ?? p.y ?? 0;
}

export class CityNav {
  constructor(game) {
    this.game = game;
    this.city = game.world ?? {};
    this.roads = [];
    this.walk = new Float32Array(0);
    this.walkCount = 0;
    this.grid = new Map();
    this.fallbackRoads = false;
    this.rebuild();
  }

  rebuild() {
    this._buildRoads();
    this._buildWalk();
  }

  get center() {
    const sp = this.city.spawnPoint;
    return { x: sp?.x ?? 0, z: sp?.z ?? 0 };
  }

  isWater(x, z) {
    try {
      return !!this.city.isWater?.(x, z);
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- roads
  _buildRoads() {
    const src = [];
    const c = this.city;
    if (Array.isArray(c.roads) && c.roads.length) {
      for (const r of c.roads) {
        const a = r.a ?? r.start ?? r.from ?? r.p0;
        const b = r.b ?? r.end ?? r.to ?? r.p1;
        if (!a || !b) continue;
        src.push({ ax: px(a), az: pz(a), bx: px(b), bz: pz(b), width: r.width ?? 10, lanes: r.lanes ?? 2 });
      }
    } else if (c.roadGraph?.nodes && c.roadGraph?.edges) {
      const { nodes, edges } = c.roadGraph;
      for (const e of edges) {
        const ia = Array.isArray(e) ? e[0] : (e.a ?? e.from ?? e.i ?? e.u);
        const ib = Array.isArray(e) ? e[1] : (e.b ?? e.to ?? e.j ?? e.v);
        const a = typeof ia === 'object' ? ia : nodes[ia];
        const b = typeof ib === 'object' ? ib : nodes[ib];
        if (!a || !b) continue;
        src.push({ ax: px(a), az: pz(a), bx: px(b), bz: pz(b), width: e.width ?? 10, lanes: e.lanes ?? 2 });
      }
    }
    if (!src.length) {
      // Fallback: a rectangular ring road plus a cross, around spawn.
      this.fallbackRoads = true;
      const { x, z } = this.center;
      const h = 110;
      const pts = [
        [x - h, z - h], [x + h, z - h], [x + h, z + h], [x - h, z + h],
      ];
      for (let i = 0; i < 4; i++) {
        const a = pts[i], b = pts[(i + 1) % 4];
        src.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], width: 12, lanes: 2 });
      }
    }
    this.roads = [];
    for (const r of src) {
      const dx = r.bx - r.ax, dz = r.bz - r.az;
      const len = Math.hypot(dx, dz);
      if (len < 4) continue;
      const lanesPerDir = Math.max(1, Math.floor((r.lanes ?? 2) / 2));
      const laneW = Math.min(3.6, r.width / (lanesPerDir * 2));
      this.roads.push({ ...r, dx: dx / len, dz: dz / len, len, lanesPerDir, laneW, endA: [], endB: [] });
    }
    // connectivity at endpoints (and T-junctions: endpoint near another road's interior is ignored for simplicity)
    const key = (x, z) => `${Math.round(x / 4)},${Math.round(z / 4)}`;
    const nodes = new Map();
    const add = (x, z, ri, end) => {
      // check neighbouring cells to merge close endpoints
      const kx = Math.round(x / 4), kz = Math.round(z / 4);
      for (let ox = -1; ox <= 1; ox++)
        for (let oz = -1; oz <= 1; oz++) {
          const l = nodes.get(`${kx + ox},${kz + oz}`);
          if (l) for (const n of l) if (Math.hypot(n.x - x, n.z - z) < Math.max(6, this.roads[ri].width * 0.8)) return n.list.push({ ri, end });
        }
      const k = key(x, z);
      if (!nodes.has(k)) nodes.set(k, []);
      nodes.get(k).push({ x, z, list: [{ ri, end }] });
    };
    this.roads.forEach((r, i) => {
      add(r.ax, r.az, i, 0);
      add(r.bx, r.bz, i, 1);
    });
    for (const l of nodes.values())
      for (const n of l)
        for (const m of n.list) {
          const r = this.roads[m.ri];
          const arr = m.end === 0 ? r.endA : r.endB;
          for (const o of n.list) if (o.ri !== m.ri || o.end !== m.end) arr.push(o);
        }
  }

  /** Random road whose midpoint-ish is in the ring. Returns index, or -1. */
  randomRoadNear(cx, cz, minR, maxR) {
    const n = this.roads.length;
    if (!n) return -1;
    for (let tries = 0; tries < 24; tries++) {
      const i = (Math.random() * n) | 0;
      const r = this.roads[i];
      const t = Math.random() * r.len;
      const x = r.ax + r.dx * t, z = r.az + r.dz * t;
      const d = Math.hypot(x - cx, z - cz);
      if (d >= minR && d <= maxR) return i;
    }
    // closest road fallback
    let best = -1, bd = Infinity;
    for (let i = 0; i < n; i++) {
      const r = this.roads[i];
      const d = this._distToRoad(r, cx, cz);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  _distToRoad(r, x, z) {
    let t = (x - r.ax) * r.dx + (z - r.az) * r.dz;
    t = Math.max(0, Math.min(r.len, t));
    return Math.hypot(r.ax + r.dx * t - x, r.az + r.dz * t - z);
  }

  // ---------------------------------------------------------------- walk points
  _buildWalk() {
    const pts = [];
    const c = this.city;
    if (c.sidewalkPoints && c.sidewalkPoints.length) {
      const sp = c.sidewalkPoints;
      if (ArrayBuffer.isView(sp)) {
        const stride = sp.length % 3 === 0 ? 3 : 2;
        for (let i = 0; i + stride - 1 < sp.length; i += stride) pts.push(sp[i], stride === 3 ? sp[i + 1] : NaN, sp[i + stride - 1]);
      } else for (const p of sp) pts.push(px(p), p?.y !== undefined && p?.z !== undefined ? p.y : NaN, pz(p));
    }
    if (!pts.length && !this.fallbackRoads) {
      // sidewalks either side of every road, sampled every 7m
      for (const r of this.roads) {
        const off = r.width / 2 + 2;
        const nx = -r.dz, nz = r.dx;
        for (let t = 3; t < r.len - 3; t += 7) {
          for (const s of [-1, 1]) {
            const x = r.ax + r.dx * t + nx * off * s;
            const z = r.az + r.dz * t + nz * off * s;
            pts.push(x, NaN, z);
          }
        }
      }
    }
    if (!pts.length) {
      // Probe ground for open, walkable points around spawn (fallback city).
      const { x: cx, z: cz } = this.center;
      const b = this.city.bounds;
      const R = 260;
      for (let i = 0; i < 1600; i++) {
        let x = cx + (Math.random() * 2 - 1) * R, z = cz + (Math.random() * 2 - 1) * R;
        if (b) {
          x = Math.max(b.min.x + 5, Math.min(b.max.x - 5, x));
          z = Math.max(b.min.z + 5, Math.min(b.max.z - 5, z));
        }
        pts.push(x, NaN, z);
      }
    }
    // resolve heights & reject points inside buildings / water
    const out = [];
    const phys = this.game.physics;
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], z = pts[i + 2];
      if (!isFinite(x) || !isFinite(z) || this.isWater(x, z)) continue;
      let y = pts[i + 1];
      _o.set(x, 300, z);
      const hit = phys.raycast(_o, _d, 400, G.STATIC);
      if (hit) {
        const t = hit.userData?.type;
        if (t && t !== 'ground' && t !== 'road' && t !== 'sidewalk' && t !== 'terrain' && hit.point.y > 1.2) continue; // on a roof
        if (!isFinite(y)) y = hit.point.y;
      }
      if (!isFinite(y)) y = 0;
      out.push(x, y, z);
    }
    this.walk = new Float32Array(out);
    this.walkCount = out.length / 3;
    this.grid.clear();
    for (let i = 0; i < this.walkCount; i++) {
      const k = this._cellKey(Math.floor(this.walk[i * 3] / CELL), Math.floor(this.walk[i * 3 + 2] / CELL));
      let l = this.grid.get(k);
      if (!l) this.grid.set(k, (l = []));
      l.push(i);
    }
  }

  _cellKey(ix, iz) {
    return ix * 73856093 + iz * 19349663;
  }

  /** Random walk point in ring [minR, maxR] around (cx, cz). */
  randomWalkPoint(cx, cz, minR, maxR, out) {
    if (!this.walkCount) return false;
    const w = this.walk;
    for (let tries = 0; tries < 16; tries++) {
      const a = Math.random() * Math.PI * 2;
      const r = minR + Math.random() ** 1.6 * (maxR - minR); // bias toward the near ring
      const l = this.grid.get(this._cellKey(Math.floor((cx + Math.cos(a) * r) / CELL), Math.floor((cz + Math.sin(a) * r) / CELL)));
      if (!l) continue;
      const i = l[(Math.random() * l.length) | 0];
      const d = Math.hypot(w[i * 3] - cx, w[i * 3 + 2] - cz);
      if (d < minR || d > maxR) continue;
      out.set(w[i * 3], w[i * 3 + 1], w[i * 3 + 2]);
      return true;
    }
    return false;
  }

  /** Walk point near (x,z) within [minR,maxR], favouring the given heading. */
  nearWalkPoint(x, z, minR, maxR, hx, hz, out) {
    if (!this.walkCount) return false;
    const w = this.walk;
    const ix = Math.floor(x / CELL), iz = Math.floor(z / CELL);
    let best = -1, bs = -Infinity;
    for (let ox = -1; ox <= 1; ox++)
      for (let oz = -1; oz <= 1; oz++) {
        const l = this.grid.get(this._cellKey(ix + ox, iz + oz));
        if (!l) continue;
        for (let s = 0; s < 4; s++) {
          const i = l[(Math.random() * l.length) | 0];
          const dx = w[i * 3] - x, dz = w[i * 3 + 2] - z;
          const d = Math.hypot(dx, dz);
          if (d < minR || d > maxR) continue;
          const score = ((dx * hx + dz * hz) / d) + Math.random() * 0.8;
          if (score > bs) { bs = score; best = i; }
        }
      }
    if (best < 0) return false;
    out.set(w[best * 3], w[best * 3 + 1], w[best * 3 + 2]);
    return true;
  }

  groundY(x, z, fromY = 200) {
    _o.set(x, fromY, z);
    const hit = this.game.physics.raycast(_o, _d, fromY + 50, G.STATIC);
    return hit ? hit.point.y : 0;
  }
}

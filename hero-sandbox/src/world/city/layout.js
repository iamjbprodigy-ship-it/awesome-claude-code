import * as THREE from 'three';
import { makeRng } from './rng.js';

/**
 * Pure-data city layout (no Three meshes, no physics). Deterministic for a given seed + quality.
 *
 * World frame: +x east, -z north, +z south. Ground = y 0. Play area 1200 x 1200 m (-600..600).
 *   - River runs north/south at x 315..385, flowing into a bay south of z = 520.
 *   - Industrial/docks district east of the river, downtown centered near (20, -80),
 *     a park at x -290..-106 / z 106..294, residential ring on the north/west edge.
 */
export const C = {
  HALF: 600,
  RIVER_X0: 315,
  RIVER_X1: 385,
  SHORE_Z: 520, // land ends here, bay to the south
  FAR_SHORE_Z: 1050, // (visual) opposite bay shore
  WATER_LEVEL: -1.2,
  BED: -5,
  SIDEWALK: 5,
  LANE_WIDTH: 3.5,
  AVENUE: { width: 20, lanes: 4 },
  STREET: { width: 12, lanes: 2 },
  FLOOR: 3.5,
};

const AVENUE_X = new Set([-300, 0, 400]);
const AVENUE_Z = new Set([-400, -100]);
const BRIDGE_Z = new Set([-100, 200]);
const PARK = { x0: -300, x1: -100, z0: 100, z1: 300 }; // road-line rectangle swallowed by the park

const COLORS = {
  glass: [0x5a7fa0, 0x6d8fae, 0x3f6b8a, 0x7aa0b8, 0x8fa9b5, 0x4a5e70, 0x557a86, 0x9db4c4],
  concrete: [0xb8b2a6, 0xa8a8a8, 0xc9c2b4, 0x9a9590, 0xd2cbbd, 0x8f8b84],
  brick: [0x8a4b3a, 0x9c5a44, 0x7a3e30, 0xa86c50, 0x6f4636, 0xb07a5c],
  industrial: [0x7d8388, 0x8c7f6a, 0x6b7a6e, 0x9a8a72, 0x5f6a72, 0xa39a86],
};

const inSpans = (spans, v) => spans.some((s) => v >= s[0] - 1e-6 && v <= s[1] + 1e-6);

export function buildLayout(quality = 'high', seed = 20251218) {
  const rng = makeRng(seed);
  const L = {
    xRoads: [], zRoads: [], nodes: [], edges: [], roads: [], intersections: [],
    cells: [], buildings: [], trees: [], lampSpots: [], parkingSpots: [],
    sidewalkGraph: { nodes: [], edges: [] }, sidewalkPoints: [],
    bridges: [], piers: [], parkPaths: [],
  };

  // ---------------------------------------------------------------- roads
  const xs = [-500, -400, -300, -200, -100, 0, 100, 200, 300, 400, 500];
  for (const x of xs) {
    const t = AVENUE_X.has(x) ? C.AVENUE : C.STREET;
    let spans = [[-C.HALF, 500]];
    if (x > PARK.x0 && x < PARK.x1) spans = [[-C.HALF, PARK.z0], [PARK.z1, 500]];
    L.xRoads.push({ x, width: t.width, lanes: t.lanes, spans });
  }
  for (let z = -500; z <= 500; z += 100) {
    const t = AVENUE_Z.has(z) ? C.AVENUE : C.STREET;
    let spans = BRIDGE_Z.has(z) ? [[-C.HALF, C.HALF]] : [[-C.HALF, 300], [400, C.HALF]];
    if (z > PARK.z0 && z < PARK.z1) {
      const out = [];
      for (const [a, b] of spans) {
        if (b <= PARK.x0 || a >= PARK.x1) out.push([a, b]);
        else {
          if (a < PARK.x0) out.push([a, PARK.x0]);
          if (b > PARK.x1) out.push([PARK.x1, b]);
        }
      }
      spans = out;
    }
    L.zRoads.push({ z, width: t.width, lanes: t.lanes, spans, bridge: BRIDGE_Z.has(z) });
  }

  const nodeKey = new Map();
  const getNode = (x, z) => {
    const k = `${x},${z}`;
    let i = nodeKey.get(k);
    if (i === undefined) {
      i = L.nodes.length;
      nodeKey.set(k, i);
      L.nodes.push({ p: new THREE.Vector3(x, 0, z), isect: false, wx: 0, wz: 0 });
    }
    return i;
  };
  // intersections
  for (const xr of L.xRoads)
    for (const zr of L.zRoads)
      if (inSpans(xr.spans, zr.z) && inSpans(zr.spans, xr.x)) {
        const n = L.nodes[getNode(xr.x, zr.z)];
        n.isect = true;
        n.wx = xr.width;
        n.wz = zr.width;
        L.intersections.push(n);
      }
  const addEdges = (road, axis) => {
    const along = axis === 'x' ? road.x : road.z;
    for (const [s0, s1] of road.spans) {
      const pts = new Set([s0, s1]);
      for (const o of axis === 'x' ? L.zRoads : L.xRoads) {
        const v = axis === 'x' ? o.z : o.x;
        if (v > s0 && v < s1 && inSpans(o.spans, along)) pts.add(v);
      }
      const sorted = [...pts].sort((a, b) => a - b);
      for (let i = 0; i < sorted.length - 1; i++) {
        const ia = axis === 'x' ? getNode(along, sorted[i]) : getNode(sorted[i], along);
        const ib = axis === 'x' ? getNode(along, sorted[i + 1]) : getNode(sorted[i + 1], along);
        const a = L.nodes[ia], b = L.nodes[ib];
        const isBridge = axis === 'z' && road.bridge && sorted[i] < C.RIVER_X1 && sorted[i + 1] > C.RIVER_X0;
        L.edges.push([ia, ib]);
        L.roads.push({
          a: a.p, b: b.p, width: road.width, lanes: road.lanes,
          kind: isBridge ? 'bridge' : road.lanes === 4 ? 'avenue' : 'street',
          axis, nodeA: ia, nodeB: ib,
        });
      }
    }
  };
  for (const r of L.xRoads) addEdges(r, 'x');
  for (const r of L.zRoads) addEdges(r, 'z');

  // ---------------------------------------------------------------- bridges & piers
  for (const zr of L.zRoads) {
    if (!zr.bridge) continue;
    L.bridges.push({
      z: zr.z, width: zr.width, deckWidth: zr.width + 8,
      x0: C.RIVER_X0, x1: C.RIVER_X1, style: zr.width > 15 ? 'cable' : 'arch',
    });
  }
  L.piers.push({ x0: 418, x1: 482, z0: C.SHORE_Z, z1: 596 }, { x0: 520, x1: 588, z0: C.SHORE_Z, z1: 590 },
    { x0: -470, x1: -430, z0: C.SHORE_Z, z1: 575 }); // small ferry pier west

  // ---------------------------------------------------------------- cells
  const westX = xs.filter((x) => x <= 300);
  const eastX = xs.filter((x) => x >= 400);
  const zLines = L.zRoads;
  const widthX = (x) => L.xRoads.find((r) => r.x === x).width;
  const bandsFrom = (lines, wOf, start, end) => {
    const out = [];
    let prev = start;
    for (const l of lines) {
      out.push([prev, l - wOf(l) / 2]);
      prev = l + wOf(l) / 2;
    }
    out.push([prev, end]);
    return out;
  };
  const zBands = bandsFrom(zLines.map((r) => r.z), (z) => zLines.find((r) => r.z === z).width, -C.HALF, C.SHORE_Z);
  const xBandsW = bandsFrom(westX, widthX, -C.HALF, C.RIVER_X0);
  const xBandsE = bandsFrom(eastX, widthX, C.RIVER_X1, C.HALF);

  const parkCell = {
    x0: PARK.x0 + widthX(PARK.x0) / 2, x1: PARK.x1 - widthX(PARK.x1) / 2,
    z0: PARK.z0 + zLines.find((r) => r.z === PARK.z0).width / 2, z1: PARK.z1 - zLines.find((r) => r.z === PARK.z1).width / 2,
  };
  const districtOf = (cx, cz, east, thin) => {
    if (thin) return 'sidewalk';
    if (east) return cz > 400 ? 'docks' : 'industrial';
    if (cz > 400) return 'waterfront';
    if (Math.hypot(cx - 20, (cz + 80) * 0.9) < 245) return 'downtown';
    if (cx < -400 || cz < -400) return 'residential';
    return 'midtown';
  };
  for (const [bands, east] of [[xBandsW, false], [xBandsE, true]]) {
    for (const [x0, x1] of bands)
      for (const [z0, z1] of zBands) {
        const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
        if (cx > PARK.x0 && cx < PARK.x1 && cz > PARK.z0 && cz < PARK.z1) continue;
        const thin = x1 - x0 < 25 || z1 - z0 < 25;
        L.cells.push({ x0, x1, z0, z1, cx, cz, east, thin, district: districtOf(cx, cz, east, thin) });
      }
  }
  L.cells.push({ ...parkCell, cx: (parkCell.x0 + parkCell.x1) / 2, cz: (parkCell.z0 + parkCell.z1) / 2, east: false, thin: false, district: 'park' });

  // ---------------------------------------------------------------- buildings
  const SW = C.SIDEWALK;
  const push = (x, z, w, d, floors, style, district, rotationY = 0) => {
    floors = Math.max(2, Math.round(floors));
    L.buildings.push({
      position: new THREE.Vector3(x, 0, z),
      size: new THREE.Vector3(+w.toFixed(2), floors * C.FLOOR, +d.toFixed(2)),
      rotationY,
      style,
      color: rng.pick(COLORS[style]),
      floorHeight: C.FLOOR,
      district,
    });
  };
  const subdivide = (x0, x1, z0, z1, target) => {
    const nx = Math.max(1, Math.round((x1 - x0) / target));
    const nz = Math.max(1, Math.round((z1 - z0) / target));
    const out = [];
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < nz; j++)
        out.push([x0 + ((x1 - x0) * i) / nx, x0 + ((x1 - x0) * (i + 1)) / nx, z0 + ((z1 - z0) * j) / nz, z0 + ((z1 - z0) * (j + 1)) / nz]);
    return out;
  };
  const subdivideXZ = (x0, x1, z0, z1, nx, nz) => {
    const out = [];
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < nz; j++)
        out.push([x0 + ((x1 - x0) * i) / nx, x0 + ((x1 - x0) * (i + 1)) / nx, z0 + ((z1 - z0) * j) / nz, z0 + ((z1 - z0) * (j + 1)) / nz]);
    return out;
  };
  const styleMix = (mix) => {
    let r = rng();
    for (const [s, p] of mix) if ((r -= p) <= 0) return s;
    return mix[mix.length - 1][0];
  };
  const LANDMARK = { x: 50, z: -50 };

  for (const c of L.cells) {
    if (c.thin || c.district === 'park') continue;
    const lx0 = c.x0 + SW, lx1 = c.x1 - SW, lz0 = c.z0 + SW, lz1 = c.z1 - SW;
    const lw = lx1 - lx0, ld = lz1 - lz0;
    if (lw < 12 || ld < 12) continue;
    const d = c.district;
    if (d === 'downtown') {
      const dist = Math.hypot(c.cx - 20, (c.cz + 80) * 0.9);
      const k = Math.pow(THREE.MathUtils.clamp(1 - dist / 245, 0, 1), 1.1);
      if (LANDMARK.x > lx0 && LANDMARK.x < lx1 && LANDMARK.z > lz0 && LANDMARK.z < lz1) {
        const s = Math.min(lw, ld) * 0.6;
        push(c.cx, c.cz, s, s, 70, 'glass', d); // the 245 m landmark tower, open plaza around it
        continue;
      }
      for (const [a0, a1, b0, b1] of subdivide(lx0, lx1, lz0, lz1, 38)) {
        if (rng.chance(0.1)) continue; // plaza
        const g = rng.range(4, 9);
        const w = a1 - a0 - g, dd = b1 - b0 - g;
        const hMax = 60 + 175 * k;
        const h = Math.max(60, rng.range(0.5, 1) * hMax);
        push((a0 + a1) / 2, (b0 + b1) / 2, w, dd, h / C.FLOOR, styleMix([['glass', 0.65], ['concrete', 0.35]]), d);
      }
    } else if (d === 'midtown' || d === 'waterfront') {
      const wf = d === 'waterfront';
      const subs = !wf && rng.chance(0.4) ? subdivideXZ(lx0, lx1, lz0, lz1, ...(rng.chance(0.5) ? [2, 1] : [1, 2])) : subdivide(lx0, lx1, lz0, lz1, 38);
      for (const [a0, a1, b0, b1] of subs) {
        if (rng.chance(0.1)) continue;
        const g = rng.range(2.5, 6);
        const h = wf ? rng.range(30, 85) : rng.range(18, 66);
        const style = wf ? styleMix([['glass', 0.55], ['concrete', 0.45]]) : styleMix([['concrete', 0.45], ['glass', 0.25], ['brick', 0.3]]);
        push((a0 + a1) / 2, (b0 + b1) / 2, a1 - a0 - g, b1 - b0 - g, h / C.FLOOR, style, d);
      }
    } else if (d === 'residential') {
      // two long apartment slabs per block, split along a random axis
      const alongX = rng.chance(0.5);
      const parts = alongX ? subdivideXZ(lx0, lx1, lz0, lz1, 1, 2) : subdivideXZ(lx0, lx1, lz0, lz1, 2, 1);
      for (const [a0, a1, b0, b1] of parts) {
        if (rng.chance(0.08)) continue; // courtyard
        const g = rng.range(3, 6);
        push((a0 + a1) / 2, (b0 + b1) / 2, a1 - a0 - g, b1 - b0 - g, rng.int(3, 9), styleMix([['brick', 0.7], ['concrete', 0.3]]), d);
      }
    } else {
      // industrial / docks: big warehouses, the odd silo / factory block
      const along = lw >= ld ? 'x' : 'z';
      const split = rng.chance(0.35);
      let main = [lx0, lx1, lz0, lz1];
      if (split) {
        const f = 0.7;
        if (along === 'x') {
          main = [lx0, lx0 + lw * f, lz0, lz1];
          const sx0 = lx0 + lw * f + 4, cx = (sx0 + lx1) / 2, sw = Math.min(lx1 - sx0, 12);
          push(cx, lz0 + ld * 0.3, sw, sw, rng.int(8, 13), 'industrial', d);
          push(cx, lz0 + ld * 0.72, sw, sw, rng.int(6, 11), 'industrial', d);
        } else {
          main = [lx0, lx1, lz0, lz0 + ld * f];
          const sz0 = lz0 + ld * f + 4, cz = (sz0 + lz1) / 2, sw = Math.min(lz1 - sz0, 12);
          push(lx0 + lw * 0.3, cz, sw, sw, rng.int(8, 13), 'industrial', d);
          push(lx0 + lw * 0.72, cz, sw, sw, rng.int(6, 11), 'industrial', d);
        }
      }
      const parts = rng.chance(0.5) ? subdivide(...main, 45) : [main];
      for (const [a0, a1, b0, b1] of parts) {
        const g = rng.range(5, 9);
        const brick = rng.chance(0.2);
        push((a0 + a1) / 2, (b0 + b1) / 2, a1 - a0 - g, b1 - b0 - g, brick ? rng.int(4, 6) : rng.int(3, 5), brick ? 'brick' : 'industrial', d);
      }
    }
  }
  for (const p of L.piers.slice(0, 2)) {
    const w = p.x1 - p.x0 - 16, dd = (p.z1 - p.z0) * 0.45;
    push((p.x0 + p.x1) / 2, p.z0 + 10 + dd / 2, w, dd, 3, 'industrial', 'docks');
  }

  // ---------------------------------------------------------------- park paths
  {
    const p = parkCell, mx = (p.x0 + p.x1) / 2, mz = (p.z0 + p.z1) / 2;
    L.parkPaths.push({ a: new THREE.Vector3(p.x0, 0, p.z0), b: new THREE.Vector3(p.x1, 0, p.z1), width: 4 });
    L.parkPaths.push({ a: new THREE.Vector3(p.x1, 0, p.z0), b: new THREE.Vector3(p.x0, 0, p.z1), width: 4 });
    L.parkPaths.push({ a: new THREE.Vector3(mx, 0, p.z0), b: new THREE.Vector3(mx, 0, p.z1), width: 5 });
    L.parkPaths.push({ a: new THREE.Vector3(p.x0, 0, mz), b: new THREE.Vector3(p.x1, 0, mz), width: 5 });
    L.parkPlaza = { x: mx, z: mz, r: 14 };
  }

  // ---------------------------------------------------------------- sidewalk furniture: trees, lamps
  const treeSpacing = quality === 'high' ? 19 : quality === 'medium' ? 26 : 40;
  const parkSpacing = quality === 'high' ? 9 : quality === 'medium' ? 11 : 14;
  const treeDistricts = new Set(['midtown', 'residential', 'waterfront', 'park', 'downtown']);
  const addTree = (x, z, s = 1) => L.trees.push({ x, z, s: s * rng.range(0.8, 1.25), hue: rng() });
  for (const c of L.cells) {
    if (c.thin) continue;
    const sides = [
      // [ax, az, bx, bz, inward normal x, z]
      [c.x0, c.z0, c.x1, c.z0, 0, 1],
      [c.x1, c.z0, c.x1, c.z1, -1, 0],
      [c.x1, c.z1, c.x0, c.z1, 0, -1],
      [c.x0, c.z1, c.x0, c.z0, 1, 0],
    ];
    for (const [ax, az, bx, bz, nx, nz] of sides) {
      const len = Math.hypot(bx - ax, bz - az);
      const dx = (bx - ax) / len, dz = (bz - az) / len;
      const lampT = [];
      for (let t = 16; t < len - 10; t += 32) {
        lampT.push(t);
        L.lampSpots.push({ position: new THREE.Vector3(ax + dx * t + nx * 0.7, 0, az + dz * t + nz * 0.7), rotationY: Math.atan2(-nx, -nz) });
      }
      const dense = c.district === 'downtown' ? 2 : 1;
      if (!treeDistricts.has(c.district) || c.east) continue;
      for (let t = 10; t < len - 9; t += treeSpacing * dense) {
        if (lampT.some((l) => Math.abs(l - t) < 3)) continue;
        addTree(ax + dx * t + nx * 1.8, az + dz * t + nz * 1.8, 0.85);
      }
    }
  }
  {
    const p = parkCell;
    const nearPath = (x, z) =>
      L.parkPaths.some((pp) => distToSeg(x, z, pp.a, pp.b) < pp.width / 2 + 2.5) || Math.hypot(x - L.parkPlaza.x, z - L.parkPlaza.z) < L.parkPlaza.r + 4;
    for (let x = p.x0 + SW + 4; x < p.x1 - SW - 3; x += parkSpacing)
      for (let z = p.z0 + SW + 4; z < p.z1 - SW - 3; z += parkSpacing) {
        if (rng.chance(0.18)) continue;
        const tx = x + rng.range(-3, 3), tz = z + rng.range(-3, 3);
        if (nearPath(tx, tz)) continue;
        addTree(tx, tz, 1.2);
      }
  }

  // ---------------------------------------------------------------- parking spots (curbside lane)
  {
    const prng = makeRng(seed ^ 0x9e3779b9);
    for (const r of L.roads) {
      if (r.kind === 'bridge') continue;
      const na = L.nodes[r.nodeA], nb = L.nodes[r.nodeB];
      const dir = new THREE.Vector3().subVectors(r.b, r.a);
      const len = dir.length();
      dir.normalize();
      const side = new THREE.Vector3(-dir.z, 0, dir.x);
      const off = r.width / 2 - 1.3;
      const t0 = (na.isect ? 12 : 4), t1 = len - (nb.isect ? 12 : 4);
      for (let t = t0; t < t1; t += 9)
        for (const sgn of [-1, 1]) {
          if (!prng.chance(0.5)) continue;
          const p = r.a.clone().addScaledVector(dir, t).addScaledVector(side, off * sgn);
          // drive on the right: the curb lane on side `sgn` faces +dir when sgn = +1 (side = right of dir)
          const fwd = sgn > 0 ? dir : dir.clone().negate();
          L.parkingSpots.push({ position: p, rotationY: Math.atan2(fwd.x, fwd.z) });
        }
    }
  }

  // ---------------------------------------------------------------- sidewalk graph
  {
    const g = L.sidewalkGraph;
    const key = (x, z) => `${Math.round(x * 2)},${Math.round(z * 2)}`;
    const idx = new Map();
    const nodeAt = (x, z) => {
      const k = key(x, z);
      if (!idx.has(k)) {
        idx.set(k, g.nodes.length);
        g.nodes.push(new THREE.Vector3(x, 0, z));
      }
      return idx.get(k);
    };
    const inset = SW / 2;
    for (const c of L.cells) {
      const i = Math.min(inset, (c.x1 - c.x0) / 2), j = Math.min(inset, (c.z1 - c.z0) / 2);
      const pts = [[c.x0 + i, c.z0 + j], [c.x1 - i, c.z0 + j], [c.x1 - i, c.z1 - j], [c.x0 + i, c.z1 - j]];
      const ids = pts.map(([x, z]) => nodeAt(x, z));
      for (let k = 0; k < 4; k++) {
        const a = ids[k], b = ids[(k + 1) % 4];
        if (a !== b) g.edges.push([a, b]);
        const pa = g.nodes[a], pb = g.nodes[b];
        const n = Math.max(1, Math.round(pa.distanceTo(pb) / 8));
        for (let s = 0; s < n; s++) L.sidewalkPoints.push(pa.clone().lerp(pb, s / n));
      }
    }
    // crosswalks at intersections
    for (const n of L.intersections) {
      const ox = n.wx / 2 + inset, oz = n.wz / 2 + inset;
      const X = n.p.x, Z = n.p.z;
      const k = (sx, sz) => idx.get(key(X + sx * ox, Z + sz * oz));
      const pairs = [[k(-1, -1), k(1, -1)], [k(-1, 1), k(1, 1)], [k(-1, -1), k(-1, 1)], [k(1, -1), k(1, 1)]];
      for (const [a, b] of pairs) if (a !== undefined && b !== undefined) g.edges.push([a, b]);
    }
  }

  return L;
}

export function distToSeg(x, z, a, b) {
  const abx = b.x - a.x, abz = b.z - a.z;
  const t = THREE.MathUtils.clamp(((x - a.x) * abx + (z - a.z) * abz) / (abx * abx + abz * abz), 0, 1);
  return Math.hypot(x - (a.x + abx * t), z - (a.z + abz * t));
}

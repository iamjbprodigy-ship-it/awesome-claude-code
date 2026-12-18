import * as THREE from 'three';
import { GeoBuilder } from './GeoBuilder.js';
import { C } from './layout.js';
import { roadAtlas, pavingTexture, grassTexture, facadeTextures, ROAD_TILE, PAVE_TILE, GRASS_TILE } from './textures.js';
import { makeRng } from './rng.js';

/**
 * Builds every static, non-destructible piece of the city: ground, roads, sidewalks, embankments,
 * piers, bridges, park, trees, distant skyline, water — plus their static colliders.
 * Each category is merged into one geometry / one material (≈ 9 draw calls total).
 */
const FAR = 3000;
const ud = (kind) => ({ userData: { type: 'ground', kind } });

export function buildScenery(city, L, sky) {
  const game = city.game;
  const { scene, physics, renderer } = game;
  const q = game.quality;
  const aniso = q === 'low' ? 1 : Math.min(renderer.capabilities.getMaxAnisotropy(), q === 'high' ? 8 : 4);
  const shadows = q !== 'low';
  const group = new THREE.Group();
  group.name = 'city-scenery';
  scene.add(group);

  const road = new GeoBuilder();
  const pave = new GeoBuilder();
  const grass = new GeoBuilder();
  const steel = new GeoBuilder();
  const water = new GeoBuilder();
  const SW = C.SIDEWALK;

  // ------------------------------------------------------------------ roads
  const col = (c, u) => (c + 0.01 + 0.98 * u) / 4;
  for (const r of L.roads) {
    const na = L.nodes[r.nodeA], nb = L.nodes[r.nodeB];
    const w = r.width, hw = w / 2, c = r.lanes === 4 ? 1 : 0;
    if (r.axis === 'x') {
      const X = r.a.x;
      const z0 = r.a.z + (na.isect ? na.wz / 2 : 0), z1 = r.b.z - (nb.isect ? nb.wz / 2 : 0);
      const uv = (cc) => (x, z) => [col(cc, (x - (X - hw)) / w), z / ROAD_TILE];
      const s0 = na.isect ? z0 + 4 : z0, s1 = nb.isect ? z1 - 4 : z1;
      if (na.isect) road.quadXZ(X - hw, z0, X + hw, s0, 0, 0xffffff, uv(2));
      road.quadXZ(X - hw, s0, X + hw, s1, 0, 0xffffff, uv(c));
      if (nb.isect) road.quadXZ(X - hw, s1, X + hw, z1, 0, 0xffffff, uv(2));
    } else {
      const Z = r.a.z;
      const x0 = r.a.x + (na.isect ? na.wx / 2 : 0), x1 = r.b.x - (nb.isect ? nb.wx / 2 : 0);
      const uv = (cc) => (x, z) => [col(cc, (z - (Z - hw)) / w), x / ROAD_TILE];
      const s0 = na.isect ? x0 + 4 : x0, s1 = nb.isect ? x1 - 4 : x1;
      if (na.isect) road.quadXZ(x0, Z - hw, s0, Z + hw, 0, 0xffffff, uv(2));
      road.quadXZ(s0, Z - hw, s1, Z + hw, 0, 0xffffff, uv(c));
      if (nb.isect) road.quadXZ(s1, Z - hw, x1, Z + hw, 0, 0xffffff, uv(2));
    }
  }
  for (const n of L.intersections) {
    const x0 = n.p.x - n.wx / 2, z0 = n.p.z - n.wz / 2;
    road.quadXZ(x0, z0, x0 + n.wx, z0 + n.wz, 0, 0xffffff, (x, z) => [col(3, (x - x0) / n.wx), (z - z0) / ROAD_TILE]);
  }

  // ------------------------------------------------------------------ blocks: sidewalks, curbs, lots
  const lotColor = { downtown: 0xbdb6aa, midtown: 0xa9a49b, residential: 0x9c968b, waterfront: 0xbbb5aa, industrial: 0x85827b, docks: 0x7d7a74 };
  const SIDE = 0xeceae4, CURB = 0xf4f2ec;
  const pv = (x, z) => [x / PAVE_TILE, z / PAVE_TILE];
  const isBoundary = (v) => [-C.HALF, C.HALF, C.RIVER_X0, C.RIVER_X1, C.SHORE_Z].some((b) => Math.abs(v - b) < 1e-6);
  for (const c of L.cells) {
    if (c.thin) {
      pave.quadXZ(c.x0, c.z0, c.x1, c.z1, 0, SIDE, pv);
      continue;
    }
    const ix0 = c.x0 + SW, ix1 = c.x1 - SW, iz0 = c.z0 + SW, iz1 = c.z1 - SW;
    pave.quadXZ(c.x0, c.z0, c.x1, iz0, 0, SIDE, pv);
    pave.quadXZ(c.x0, iz1, c.x1, c.z1, 0, SIDE, pv);
    pave.quadXZ(c.x0, iz0, ix0, iz1, 0, SIDE, pv);
    pave.quadXZ(ix1, iz0, c.x1, iz1, 0, SIDE, pv);
    if (c.district === 'park') grass.quadXZ(ix0, iz0, ix1, iz1, 0, 0xffffff, (x, z) => [x / GRASS_TILE, z / GRASS_TILE]);
    else pave.quadXZ(ix0, iz0, ix1, iz1, 0, lotColor[c.district] ?? 0xa0a0a0, pv);
    // curbs (15 cm) on road-facing sides
    const ch = 0.15, ct = 0.3;
    if (!isBoundary(c.z0)) pave.box(c.cx, ch / 2, c.z0 + ct / 2, c.x1 - c.x0, ch, ct, CURB);
    if (!isBoundary(c.z1)) pave.box(c.cx, ch / 2, c.z1 - ct / 2, c.x1 - c.x0, ch, ct, CURB);
    if (!isBoundary(c.x0)) pave.box(c.x0 + ct / 2, ch / 2, c.cz, ct, ch, c.z1 - c.z0 - 2 * ct, CURB);
    if (!isBoundary(c.x1)) pave.box(c.x1 - ct / 2, ch / 2, c.cz, ct, ch, c.z1 - c.z0 - 2 * ct, CURB);
  }

  // ------------------------------------------------------------------ park: paths, plaza, fountain
  for (const p of L.parkPaths) {
    const d = new THREE.Vector3().subVectors(p.b, p.a);
    const len = d.length();
    pave.box((p.a.x + p.b.x) / 2, 0.01, (p.a.z + p.b.z) / 2, p.width, 0.02, len, 0xd8cfbd, Math.atan2(d.x, d.z), [p.width / PAVE_TILE, len / PAVE_TILE]);
  }
  {
    const pl = L.parkPlaza;
    const disc = new THREE.CircleGeometry(pl.r, 24).rotateX(-Math.PI / 2);
    pave.addGeometry(disc, new THREE.Matrix4().makeTranslation(pl.x, 0.03, pl.z), 0xd8cfbd, [pl.r * 2 / PAVE_TILE, pl.r * 2 / PAVE_TILE]);
    const basin = new THREE.CylinderGeometry(6, 6.3, 0.7, 24, 1, true);
    pave.addGeometry(basin, new THREE.Matrix4().makeTranslation(pl.x, 0.35, pl.z), 0xcfc9bd);
    const rim = new THREE.RingGeometry(5.6, 6, 24).rotateX(-Math.PI / 2);
    pave.addGeometry(rim, new THREE.Matrix4().makeTranslation(pl.x, 0.7, pl.z), 0xe0dbd0);
    const pillar = new THREE.CylinderGeometry(0.6, 0.9, 2.6, 10);
    pave.addGeometry(pillar, new THREE.Matrix4().makeTranslation(pl.x, 1.3, pl.z), 0xcfc9bd);
    const wd = new THREE.CircleGeometry(6, 24).rotateX(-Math.PI / 2);
    water.addGeometry(wd, new THREE.Matrix4().makeTranslation(pl.x, 0.5, pl.z), 0xffffff);
    physics.addStaticBox(new THREE.Vector3(pl.x, 0.35, pl.z), new THREE.Vector3(8.6, 0.7, 8.6), ud('fountain'));
  }

  // ------------------------------------------------------------------ countryside around the city
  const gtint = 0xc9cfae;
  const guv = (x, z) => [x / GRASS_TILE, z / GRASS_TILE];
  grass.quadXZ(-FAR, -FAR, C.RIVER_X0, -C.HALF, 0, gtint, guv);
  grass.quadXZ(C.RIVER_X1, -FAR, FAR, -C.HALF, 0, gtint, guv);
  grass.quadXZ(-FAR, -C.HALF, -C.HALF, C.SHORE_Z, 0, gtint, guv);
  grass.quadXZ(C.HALF, -C.HALF, FAR, C.SHORE_Z, 0, gtint, guv);
  grass.quadXZ(-FAR, C.FAR_SHORE_Z, FAR, FAR, 0, gtint, guv);

  // ------------------------------------------------------------------ embankments, water, piers, parapets
  const WALL = 0x9c958a;
  const wall = (ax, az, bx, bz, y0, y1, color = WALL) => {
    const len = Math.hypot(bx - ax, bz - az);
    pave.quad({ x: ax, y: y0, z: az }, { x: bx, y: y0, z: bz }, { x: bx, y: y1, z: bz }, { x: ax, y: y1, z: az }, color,
      [[0, y0 / 4], [len / 4, y0 / 4], [len / 4, y1 / 4], [0, y1 / 4]]);
  };
  wall(C.RIVER_X0, C.SHORE_Z, C.RIVER_X0, -FAR, C.BED, 0);
  wall(C.RIVER_X1, -FAR, C.RIVER_X1, C.SHORE_Z, C.BED, 0);
  wall(-FAR, C.SHORE_Z, C.RIVER_X0, C.SHORE_Z, C.BED, 0);
  wall(C.RIVER_X1, C.SHORE_Z, FAR, C.SHORE_Z, C.BED, 0);
  wall(FAR, C.FAR_SHORE_Z, -FAR, C.FAR_SHORE_Z, C.BED, 0);
  water.quadXZ(C.RIVER_X0, -FAR, C.RIVER_X1, C.SHORE_Z, C.WATER_LEVEL, 0xffffff);
  water.quadXZ(-FAR, C.SHORE_Z, FAR, C.FAR_SHORE_Z, C.WATER_LEVEL, 0xffffff);

  const land = (x0, x1, z0, z1, top, bottom, kind) =>
    physics.addStaticBox(new THREE.Vector3((x0 + x1) / 2, (top + bottom) / 2, (z0 + z1) / 2), new THREE.Vector3(x1 - x0, top - bottom, z1 - z0), ud(kind));
  land(-FAR, C.RIVER_X0, -FAR, C.SHORE_Z, 0, -10, 'land');
  land(C.RIVER_X1, FAR, -FAR, C.SHORE_Z, 0, -10, 'land');
  land(C.RIVER_X0, C.RIVER_X1, -FAR, C.SHORE_Z, C.BED, C.BED - 10, 'riverbed');
  land(-FAR, FAR, C.SHORE_Z, C.FAR_SHORE_Z, C.BED, C.BED - 10, 'riverbed');
  land(-FAR, FAR, C.FAR_SHORE_Z, FAR, 0, -10, 'land');

  for (const p of L.piers) {
    pave.quadXZ(p.x0, p.z0, p.x1, p.z1, 0, 0x8f8a80, pv);
    wall(p.x0, p.z0, p.x0, p.z1, C.BED, 0, 0x6f6a62);
    wall(p.x0, p.z1, p.x1, p.z1, C.BED, 0, 0x6f6a62);
    wall(p.x1, p.z1, p.x1, p.z0, C.BED, 0, 0x6f6a62);
    land(p.x0, p.x1, p.z0, p.z1, 0, C.BED, 'pier');
    // bollards
    for (let x = p.x0 + 3; x < p.x1 - 2; x += 8) pave.box(x, 0.35, p.z1 - 0.8, 0.5, 0.7, 0.5, 0x3a3a3a);
  }

  // parapets along water edges (with gaps for bridges / piers)
  const PAR = 0xc9c4b8, ph = 0.9, pt = 0.5;
  const parapetRun = (fixed, axis, from, to, gaps) => {
    const g = gaps.slice().sort((a, b) => a[0] - b[0]);
    let s = from;
    const segs = [];
    for (const [a, b] of g) {
      if (b <= s || a >= to) continue;
      if (a > s) segs.push([s, a]);
      s = Math.max(s, b);
    }
    if (s < to) segs.push([s, to]);
    for (const [a, b] of segs) {
      const m = (a + b) / 2, len = b - a;
      if (axis === 'z') {
        pave.box(fixed, ph / 2, m, pt, ph, len, PAR);
        physics.addStaticBox(new THREE.Vector3(fixed, ph / 2, m), new THREE.Vector3(pt, ph, len), ud('parapet'));
      } else {
        pave.box(m, ph / 2, fixed, len, ph, pt, PAR);
        physics.addStaticBox(new THREE.Vector3(m, ph / 2, fixed), new THREE.Vector3(len, ph, pt), ud('parapet'));
      }
    }
  };
  const bridgeGaps = L.bridges.map((b) => [b.z - b.deckWidth / 2, b.z + b.deckWidth / 2]);
  parapetRun(C.RIVER_X0 - pt / 2, 'z', -C.HALF, C.SHORE_Z, bridgeGaps);
  parapetRun(C.RIVER_X1 + pt / 2, 'z', -C.HALF, C.SHORE_Z, bridgeGaps);
  const pierGaps = L.piers.map((p) => [p.x0, p.x1]);
  parapetRun(C.SHORE_Z - pt / 2, 'x', -C.HALF, C.RIVER_X0, pierGaps);
  parapetRun(C.SHORE_Z - pt / 2, 'x', C.RIVER_X1, C.HALF, pierGaps);

  // ------------------------------------------------------------------ bridges
  const statics = [];
  for (const b of L.bridges) buildBridge(b, pave, steel, physics, statics);

  // ------------------------------------------------------------------ materials + meshes
  const roadTex = roadAtlas(q, aniso);
  const paveTex = pavingTexture(q, aniso);
  const grassTex = grassTexture(q, aniso);
  const mats = {
    road: new THREE.MeshLambertMaterial({ map: roadTex }),
    pave: new THREE.MeshLambertMaterial({ map: paveTex, vertexColors: true, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }),
    grass: new THREE.MeshLambertMaterial({ map: grassTex, vertexColors: true }),
    steel: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.4 }),
    water: sky.waterMaterial,
  };
  const add = (gb, mat, name, cast, receive) => {
    if (!gb.triCount) return null;
    const m = new THREE.Mesh(gb.build(), mat);
    m.name = name;
    m.castShadow = cast && shadows;
    m.receiveShadow = receive && shadows;
    m.matrixAutoUpdate = false;
    m.updateMatrix();
    group.add(m);
    return m;
  };
  add(road, mats.road, 'roads', false, true);
  add(pave, mats.pave, 'paving', false, true);
  add(grass, mats.grass, 'grass', false, true);
  add(steel, mats.steel, 'bridges', true, true);
  add(water, mats.water, 'water', false, false);

  // ------------------------------------------------------------------ trees (instanced)
  buildTrees(city, L, group, physics, q, shadows);

  // ------------------------------------------------------------------ distant skyline
  city.backdropMaterial = buildBackdrop(group, q);

  city.sceneryGroup = group;
  city.materials = mats;
}

function buildBridge(b, pave, steel, physics, statics) {
  const { z: Z, width: w, deckWidth: dw, x0, x1 } = b;
  const len = x1 - x0, cx = (x0 + x1) / 2;
  const hw = w / 2;
  const DECK = 0x8d8a85;
  // deck slab (top hidden under the road + bridge sidewalks)
  pave.box(cx, -0.95, Z, len, 1.7, dw, DECK, 0);
  physics.addStaticBox(new THREE.Vector3(cx, -0.85, Z), new THREE.Vector3(len, 1.7, dw), ud('bridge'));
  // bridge sidewalks
  pave.quadXZ(x0, Z - dw / 2, x1, Z - hw, 0, 0xe2e0da, (x, z) => [x / 8, z / 8]);
  pave.quadXZ(x0, Z + hw, x1, Z + dw / 2, 0, 0xe2e0da, (x, z) => [x / 8, z / 8]);
  pave.box(cx, 0.075, Z - hw - 0.15, len, 0.15, 0.3, 0xf4f2ec);
  pave.box(cx, 0.075, Z + hw + 0.15, len, 0.15, 0.3, 0xf4f2ec);
  const rail = b.style === 'cable' ? 0xd9dde2 : 0xa8372b;
  for (const s of [-1, 1]) {
    const rz = Z + s * (dw / 2 - 0.2);
    steel.box(cx, 1.05, rz, len, 0.12, 0.12, rail);
    steel.box(cx, 0.55, rz, len, 0.08, 0.08, rail);
    for (let x = x0 + 1; x < x1; x += 2.5) steel.box(x, 0.55, rz, 0.1, 1.1, 0.1, rail);
    physics.addStaticBox(new THREE.Vector3(cx, 0.55, rz), new THREE.Vector3(len, 1.1, 0.3), ud('bridge'));
  }
  if (b.style === 'cable') {
    // H-pylon at mid-span with fanned stay cables
    const H = 52, py = (H + C.BED) / 2, PY = 0xd5d8dc;
    for (const s of [-1, 1]) {
      const pz = Z + s * (dw / 2 + 1.6);
      steel.box(cx, py, pz, 3.2, H - C.BED, 2.6, PY);
      physics.addStaticBox(new THREE.Vector3(cx, py, pz), new THREE.Vector3(3.2, H - C.BED, 2.6), ud('bridge'));
      for (const d of [-1, 1])
        for (let k = 1; k <= 4; k++) {
          const top = new THREE.Vector3(cx, H - 3 - k * 3, pz);
          const bot = new THREE.Vector3(cx + d * (6 + k * 7), 0.3, Z + s * (dw / 2 - 0.5));
          steel.beam(top, bot, 0.22, 0xeef1f4);
        }
    }
    for (const y of [H - 1.5, 22]) {
      steel.box(cx, y, Z, 2.4, 2.2, dw + 6, PY);
      physics.addStaticBox(new THREE.Vector3(cx, y, Z), new THREE.Vector3(2.4, 2.2, dw + 6), ud('bridge'));
    }
  } else {
    // twin steel through-arch with hangers and wind bracing
    const rise = 24, N = 14, ARCH = 0xb03a2c;
    for (const s of [-1, 1]) {
      const az = Z + s * (dw / 2 - 0.6);
      let prev = null;
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        const p = new THREE.Vector3(x0 + len * t, 0.5 + rise * Math.sin(Math.PI * t), az);
        if (prev) {
          const bm = steel.beam(prev, p, 1.3, ARCH);
          physics.addStaticBox(bm.center, new THREE.Vector3(1.3, bm.length, 1.3), { rotation: bm.quaternion, userData: { type: 'ground', kind: 'bridge' } });
        }
        if (i > 0 && i < N) steel.beam(new THREE.Vector3(p.x, 0.2, az), p, 0.22, 0x8a2d22);
        prev = p;
      }
    }
    for (let i = 3; i <= N - 3; i += 2) {
      const t = i / N;
      const y = 0.5 + rise * Math.sin(Math.PI * t);
      steel.box(x0 + len * t, y, Z, 0.8, 0.8, dw - 1.2, ARCH);
    }
  }
}

function buildTrees(city, L, group, physics, q, shadows) {
  const n = L.trees.length;
  if (!n) return;
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.26, 3.2, 6).translate(0, 1.6, 0);
  const crownGeo = new THREE.IcosahedronGeometry(1, q === 'low' ? 0 : 1);
  const trunks = new THREE.InstancedMesh(trunkGeo, new THREE.MeshLambertMaterial({ color: 0x5a4636 }), n);
  const crowns = new THREE.InstancedMesh(crownGeo, new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true }), n);
  const greens = [0x4d7a32, 0x5b8a3a, 0x3f6b2c, 0x6c9442, 0x4a7f45, 0x7a8f3a].map((h) => new THREE.Color(h));
  const m = new THREE.Matrix4(), qd = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3();
  const rng = makeRng(99);
  L.trees.forEach((t, i) => {
    const s = t.s;
    qd.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, rng() * Math.PI * 2);
    m.compose(p.set(t.x, 0, t.z), qd, sc.set(s, s, s));
    trunks.setMatrixAt(i, m);
    m.compose(p.set(t.x, 3.0 * s + 1.4 * s, t.z), qd, sc.set(2.5 * s * (0.9 + rng() * 0.25), 2.2 * s, 2.5 * s * (0.9 + rng() * 0.25)));
    crowns.setMatrixAt(i, m);
    crowns.setColorAt(i, greens[Math.floor(t.hue * greens.length)]);
    physics.addStaticBox(new THREE.Vector3(t.x, 1.8 * s, t.z), new THREE.Vector3(0.45 * s, 3.6 * s, 0.45 * s), { userData: { type: 'ground', kind: 'tree' } });
  });
  for (const im of [trunks, crowns]) {
    im.castShadow = shadows;
    im.receiveShadow = shadows;
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
    group.add(im);
  }
  trunks.name = 'tree-trunks';
  crowns.name = 'tree-crowns';
  city.trees = { trunks, crowns, count: n };
}

function buildBackdrop(group, q) {
  const rng = makeRng(4242);
  const gb = new GeoBuilder();
  const count = q === 'high' ? 340 : q === 'medium' ? 240 : 150;
  const regions = [
    // [x0, x1, z0, z1, weight, cluster {x,z,r,h}]
    [-1500, 1500, 1090, 1550, 0.36, { x: -150, z: 1260, r: 520, h: 190 }],
    [-1600, 1600, -1600, -760, 0.34, { x: 850, z: -1150, r: 450, h: 130 }],
    [-1600, -760, -760, 520, 0.15, { x: -1150, z: -200, r: 380, h: 90 }],
    [760, 1600, -760, 520, 0.15, { x: 1150, z: 100, r: 380, h: 100 }],
  ];
  let made = 0;
  for (const [x0, x1, z0, z1, wgt, cl] of regions) {
    const n = Math.round(count * wgt);
    for (let i = 0; i < n; i++) {
      const x = rng.range(x0, x1), z = rng.range(z0, z1);
      if (x > 290 && x < 410 && z < C.SHORE_Z + 10) continue; // river corridor
      const d = Math.hypot(x - cl.x, z - cl.z);
      const k = Math.max(0, 1 - d / cl.r);
      const h = 14 + rng() * 30 + k * k * cl.h * rng.range(0.5, 1);
      const w = rng.range(18, 45), dd = rng.range(18, 45);
      const tint = new THREE.Color().setHSL(0.58 + rng() * 0.08, 0.08 + rng() * 0.1, 0.55 + rng() * 0.2);
      farBox(gb, x, z, w, h, dd, rng() * Math.PI, tint);
      made++;
    }
  }
  const { map, emissive } = facadeTextures();
  const mat = new THREE.MeshLambertMaterial({ map, emissiveMap: emissive, emissive: 0xffffff, emissiveIntensity: 0, vertexColors: true });
  const mesh = new THREE.Mesh(gb.build(), mat);
  mesh.name = 'skyline-backdrop';
  mesh.matrixAutoUpdate = false;
  mesh.userData.count = made;
  group.add(mesh);
  return mat;
}

function farBox(gb, x, z, w, h, d, rot, color) {
  const cs = Math.cos(rot), sn = Math.sin(rot);
  const P = (lx, y, lz) => ({ x: x + lx * cs + lz * sn, y, z: z - lx * sn + lz * cs });
  const hw = w / 2, hd = d / 2;
  const corners = [P(-hw, 0, hd), P(hw, 0, hd), P(hw, 0, -hd), P(-hw, 0, -hd)];
  const lens = [w, d, w, d];
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4];
    const u1 = lens[i] / 12, v1 = h / 14;
    gb.quad({ x: a.x, y: 0, z: a.z }, { x: b.x, y: 0, z: b.z }, { x: b.x, y: h, z: b.z }, { x: a.x, y: h, z: a.z }, color,
      [[0, 0], [u1, 0], [u1, v1], [0, v1]]);
  }
  const r = [[0.004, 0.004], [0.004, 0.004], [0.004, 0.004], [0.004, 0.004]];
  const t = corners.map((c) => ({ x: c.x, y: h, z: c.z }));
  gb.quad(t[0], t[1], t[2], t[3], color.clone().multiplyScalar(0.8), r);
}

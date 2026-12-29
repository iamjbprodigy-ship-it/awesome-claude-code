import * as THREE from 'three';
import { C, distToSeg } from './layout.js';
import { CLOUD_GLSL } from './atmosphere.js';
import { makeRng } from './rng.js';

/**
 * Foliage (Environment agent)
 *   Trees   : instanced trunks + crowns. Crowns sway with city.wind + gusts (vertex), leaf translucency
 *             toward the key light + wrap fill, cloud shadows. BREAKABLE: big damage events or a fast
 *             hero (> 30 m/s) snap a tree -> instance hidden, static collider removed, a ~300 kg
 *             dynamic trunk+crown topples (budget per tier), leaves burst via game.fx.
 *   Grass   : instanced blade clumps in the park lawns (medium/high), wind bend + bend away from the hero.
 *   Bushes  : instanced low-poly shrubs along park paths (all tiers; fewer on low).
 *   Rocks   : riprap boulders at the foot of the bay/river embankments + a few in the park.
 */
const WIND_VERT = /* glsl */ `
vec4 wp = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  wp = instanceMatrix * wp;
  vec3 ip = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
#else
  vec3 ip = modelMatrix[3].xyz;
#endif
wp = modelMatrix * wp;
{
  float hgt = max(wp.y - ip.y + uWindBase, 0.0);
  float ph = dot(ip.xz, vec2(0.071, 0.113));
  float gust = 0.6 + 0.4 * sin(uFTime * 0.63 + ph * 0.5) * sin(uFTime * 0.27 + ph);
  vec2 sway = uWind * (gust * uWindAmp * hgt) + uWind * (uWindAmp * 0.3) * hgt * sin(uFTime * 2.4 + ph * 4.0 + wp.x * 0.7 + wp.z * 0.5);
#ifdef FOLIAGE_PUSH
  vec2 away = wp.xz - uHeroPos.xz;
  float hd = length(away);
  float push = (1.0 - smoothstep(0.4, 2.6, hd)) * step(abs(wp.y - uHeroPos.y), 2.5);
  sway += away / max(hd, 1e-3) * push * hgt * 0.9;
  float fade = 1.0 - smoothstep(uGrassFar * 0.7, uGrassFar, distance(ip, cameraPosition));
  wp.y = ip.y + (wp.y - ip.y) * fade;
  wp.y -= length(sway) * 0.25 * hgt;
#endif
  wp.xz += sway;
}
vFWorld = wp.xyz;
vec4 mvPosition = viewMatrix * wp;
gl_Position = projectionMatrix * mvPosition;`;

function makeFoliageMaterial(params, shared, kind, { push = false, translucent = 0.55, color = 0xffffff, flat = true } = {}) {
  const mat = new THREE.MeshLambertMaterial({ color, flatShading: flat, vertexColors: kind === 'grass' });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared.cloud, {
      uWind: shared.uWind, uFTime: shared.uTime, uHeroPos: shared.uHeroPos, uKeyDir: shared.uKeyDir, uKeyCol: shared.uKeyCol,
      uWindAmp: { value: params.amp }, uWindBase: { value: params.base }, uGrassFar: shared.uGrassFar,
    });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
uniform vec2 uWind; uniform float uFTime; uniform vec3 uHeroPos; uniform float uWindAmp; uniform float uWindBase; uniform float uGrassFar;
varying vec3 vFWorld;`)
      .replace('#include <project_vertex>', WIND_VERT);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vFWorld;
uniform vec3 uKeyDir; uniform vec3 uKeyCol;
${CLOUD_GLSL}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
  {
    float cs = cloudShadowAt(vFWorld);
    reflectedLight.directDiffuse *= cs;
    vec3 vd = normalize(vFWorld - cameraPosition);
    float trans = pow(max(dot(vd, uKeyDir), 0.0), 4.0);
    reflectedLight.directDiffuse += diffuseColor.rgb * uKeyCol * (trans * ${translucent.toFixed(2)} + 0.07) * cs;
  }`);
  };
  mat.customProgramCacheKey = () => `env-foliage-${kind}-${push}`;
  if (push) mat.defines = { FOLIAGE_PUSH: '' };
  return mat;
}

export class Foliage {
  constructor(city, L, group, shared) {
    this.city = city;
    this.game = city.game;
    this.group = group;
    this.shared = shared;
    const q = this.game.quality;
    this.q = q;
    this.fallen = [];
    this.budget = q === 'high' ? 14 : q === 'medium' ? 9 : 5;
    this.stats = { broken: 0 };
    this._v = new THREE.Vector3();
    this._m = new THREE.Matrix4();
    this._zero = new THREE.Matrix4().makeScale(0, 0, 0);
    this.buildTrees(L);
    this.buildGrass(L);
    this.buildBushesAndRocks(L);
    this.game.events.on?.('damage', (e) => this.onDamage(e));
  }

  // ------------------------------------------------------------------ trees
  buildTrees(L) {
    const { physics } = this.game;
    const q = this.q, shadows = q !== 'low';
    const n = L.trees.length;
    this.trees = [];
    this.treeGrid = new Map();
    if (!n) return;
    this.trunkGeo = new THREE.CylinderGeometry(0.16, 0.26, 3.2, 6).translate(0, 1.6, 0);
    this.crownGeo = new THREE.IcosahedronGeometry(1, q === 'low' ? 0 : 1);
    this.trunkMat = new THREE.MeshLambertMaterial({ color: 0x5a4636 });
    this.crownMat = makeFoliageMaterial({ amp: 0.011, base: 2.4 }, this.shared, 'crown');
    this.fallenCrownMat = makeFoliageMaterial({ amp: 0.004, base: 2.4 }, this.shared, 'crown-fallen', { color: 0x527f36 });
    const trunks = new THREE.InstancedMesh(this.trunkGeo, this.trunkMat, n);
    const crowns = new THREE.InstancedMesh(this.crownGeo, this.crownMat, n);
    const greens = [0x4d7a32, 0x5b8a3a, 0x3f6b2c, 0x6c9442, 0x4a7f45, 0x7a8f3a].map((h) => new THREE.Color(h));
    const m = this._m, qd = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3();
    const rng = makeRng(99);
    L.trees.forEach((t, i) => {
      const s = t.s;
      qd.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, rng() * Math.PI * 2);
      m.compose(p.set(t.x, 0, t.z), qd, sc.set(s, s, s));
      trunks.setMatrixAt(i, m);
      const cw = 2.5 * s * (0.9 + rng() * 0.25), cd = 2.5 * s * (0.9 + rng() * 0.25);
      m.compose(p.set(t.x, 4.4 * s, t.z), qd, sc.set(cw, 2.2 * s, cd));
      crowns.setMatrixAt(i, m);
      const col = greens[Math.floor(t.hue * greens.length)];
      crowns.setColorAt(i, col);
      const st = physics.addStaticBox(new THREE.Vector3(t.x, 1.8 * s, t.z), new THREE.Vector3(0.45 * s, 3.6 * s, 0.45 * s), { userData: { type: 'ground', kind: 'tree', tree: i } });
      const rec = { i, x: t.x, z: t.z, s, cw, cd, rot: qd.clone(), color: col, body: st.body, alive: true };
      this.trees.push(rec);
      const key = `${Math.floor(t.x / 20)},${Math.floor(t.z / 20)}`;
      if (!this.treeGrid.has(key)) this.treeGrid.set(key, []);
      this.treeGrid.get(key).push(rec);
    });
    for (const im of [trunks, crowns]) {
      im.castShadow = shadows;
      im.receiveShadow = shadows;
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      this.group.add(im);
    }
    trunks.name = 'tree-trunks';
    crowns.name = 'tree-crowns';
    this.trunks = trunks;
    this.crowns = crowns;
  }

  treesNear(x, z, r) {
    const out = [];
    const c0 = Math.floor((x - r) / 20), c1 = Math.floor((x + r) / 20), d0 = Math.floor((z - r) / 20), d1 = Math.floor((z + r) / 20);
    for (let a = c0; a <= c1; a++)
      for (let b = d0; b <= d1; b++) {
        const list = this.treeGrid.get(`${a},${b}`);
        if (!list) continue;
        for (const t of list) if (t.alive && (t.x - x) ** 2 + (t.z - z) ** 2 <= r * r) out.push(t);
      }
    return out;
  }

  onDamage(e) {
    if (!e?.center || !(e.power > 300)) return;
    const c = e.center;
    if (c.y > 14) return;
    const r = Math.max(e.radius ?? 1, 1) + 1.2;
    for (const t of this.treesNear(c.x, c.z, r)) {
      const d = Math.hypot(t.x - c.x, t.z - c.z);
      const eff = e.power * (d < 1.5 ? 1 : 1 - d / r);
      if (eff < 300) continue;
      const dir = this._v.set(t.x - c.x, 0, t.z - c.z);
      if (dir.lengthSq() < 1e-4 && e.direction) dir.set(e.direction.x, 0, e.direction.z);
      if (dir.lengthSq() < 1e-4) dir.set(1, 0, 0);
      this.snap(t, dir.normalize(), Math.min(eff / 1500, 3));
    }
  }

  /** Snap tree `t`, toppling toward unit vector `dir` (y ignored), strength ~0.3..3. */
  snap(t, dir, strength = 1) {
    if (!t.alive) return;
    t.alive = false;
    this.stats.broken++;
    const { physics, scene, fx } = this.game;
    this.trunks.setMatrixAt(t.i, this._zero);
    this.crowns.setMatrixAt(t.i, this._zero);
    this.trunks.instanceMatrix.needsUpdate = true;
    this.crowns.instanceMatrix.needsUpdate = true;
    try { physics.removeBody(t.body); } catch { /* already gone */ }
    const s = t.s;
    const crownPos = new THREE.Vector3(t.x, 4.4 * s, t.z);
    try {
      fx?.burst?.(crownPos, { color: t.color.getHex(), count: this.q === 'low' ? 14 : 28, speed: 5 + strength * 2, life: 1.6, size: 0.35, gravity: 3 });
      fx?.dust?.(new THREE.Vector3(t.x, 0.3, t.z), 2.5, this.q === 'low' ? 3 : 6);
    } catch { /* fx optional */ }
    this.game.events.emit?.('world:treeBroken', { position: new THREE.Vector3(t.x, 0, t.z), index: t.i });
    if (this.budget <= 0) return;
    while (this.fallen.length >= this.budget) this._removeFallen(this.fallen[0]);
    const g = new THREE.Group();
    const trunk = new THREE.Mesh(this.trunkGeo, this.trunkMat);
    trunk.position.y = -3;
    const crown = new THREE.Mesh(this.crownGeo, this.fallenCrownMat);
    crown.position.y = 1.4;
    crown.scale.set(t.cw / s, 2.2, t.cd / s);
    g.add(trunk, crown);
    g.scale.setScalar(s);
    g.position.set(t.x, 3 * s + 0.05, t.z);
    g.quaternion.copy(t.rot);
    const sh = this.q !== 'low';
    trunk.castShadow = crown.castShadow = sh;
    trunk.receiveShadow = crown.receiveShadow = sh;
    scene.add(g);
    const size = new THREE.Vector3(1.0 * s, 6 * s, 1.0 * s);
    const vol = size.x * size.y * size.z;
    const k = 0.9 + strength * 0.6;
    let entry = null;
    try {
      entry = physics.addDynamic(g, { type: 'box', size }, {
        density: 300 / vol, friction: 0.9, restitution: 0.05, angularDamping: 0.6, linearDamping: 0.1,
        velocity: { x: dir.x * strength * 2.5, y: 0.5, z: dir.z * strength * 2.5 },
        angvel: { x: dir.z * k, y: (Math.random() - 0.5) * 0.4, z: -dir.x * k },
        userData: { type: 'debris', kind: 'tree' },
      });
    } catch (e) {
      console.warn('[foliage] fallen tree physics failed', e);
    }
    this.fallen.push({ g, entry, t: 0 });
  }

  _removeFallen(f) {
    const i = this.fallen.indexOf(f);
    if (i >= 0) this.fallen.splice(i, 1);
    if (f.entry) this.game.physics.remove(f.entry);
    f.g.removeFromParent();
  }

  // ------------------------------------------------------------------ grass
  buildGrass(L) {
    const q = this.q;
    const count = q === 'high' ? 11000 : q === 'medium' ? 5500 : 0;
    const park = L.cells.find((c) => c.district === 'park' && !c.thin);
    if (!count || !park) return;
    // blade clump: 3 tapered blades (5 verts / 3 tris each), up-facing normals (lit like the lawn)
    const pos = [], col = [], nor = [];
    const root = new THREE.Color(0x2f4a1c), tip = new THREE.Color(0x9fbf5a);
    const rng = makeRng(5);
    for (let b = 0; b < 3; b++) {
      const a = (b / 3) * Math.PI + rng() * 0.6;
      const ox = (rng() - 0.5) * 0.35, oz = (rng() - 0.5) * 0.35;
      const w = 0.07, h = 0.55 + rng() * 0.35;
      const cx = Math.cos(a), cz = Math.sin(a);
      const lean = (rng() - 0.5) * 0.25;
      const P = (u, v) => [ox + cx * u * w * (1 - v * 0.85) + lean * v * cz, v * h, oz + cz * u * w * (1 - v * 0.85) - lean * v * cx];
      const vs = [P(-1, 0), P(1, 0), P(-1, 0.5), P(1, 0.5), P(0, 1)];
      const ys = [0, 0, 0.5, 0.5, 1];
      const tris = [[0, 1, 2], [1, 3, 2], [2, 3, 4]];
      for (const tr of tris)
        for (const k of tr) {
          pos.push(...vs[k]);
          nor.push(0, 1, 0);
          const c = root.clone().lerp(tip, ys[k]);
          col.push(c.r, c.g, c.b);
        }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const mat = makeFoliageMaterial({ amp: 0.06, base: 0 }, this.shared, 'grass', { push: true, translucent: 0.35, flat: false });
    mat.side = THREE.DoubleSide;
    const SW = C.SIDEWALK;
    const x0 = park.x0 + SW + 1, x1 = park.x1 - SW - 1, z0 = park.z0 + SW + 1, z1 = park.z1 - SW - 1;
    const ok = (x, z) =>
      !L.parkPaths.some((pp) => distToSeg(x, z, pp.a, pp.b) < pp.width / 2 + 0.4) && Math.hypot(x - L.parkPlaza.x, z - L.parkPlaza.z) > L.parkPlaza.r + 0.8 &&
      !L.trees.some((t) => Math.abs(t.x - x) < 0.6 && Math.abs(t.z - z) < 0.6);
    const N = 2; // 2x2 chunks for frustum culling
    const per = Math.ceil(count / (N * N));
    const m = this._m, qd = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3();
    const tint = new THREE.Color();
    this.grass = [];
    for (let a = 0; a < N; a++)
      for (let b = 0; b < N; b++) {
        const cx0 = x0 + ((x1 - x0) * a) / N, cz0 = z0 + ((z1 - z0) * b) / N;
        const cw = (x1 - x0) / N, cd = (z1 - z0) / N;
        const im = new THREE.InstancedMesh(geo, mat, per);
        let k = 0;
        for (let tries = 0; k < per && tries < per * 3; tries++) {
          // cluster toward patch noise for a natural, tufty distribution
          const x = cx0 + rng() * cw, z = cz0 + rng() * cd;
          if (Math.sin(x * 0.21) * Math.cos(z * 0.17) + rng() * 1.4 < 0.0) continue;
          if (!ok(x, z)) continue;
          qd.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, rng() * Math.PI * 2);
          const s = 0.75 + rng() * 0.6;
          m.compose(p.set(x, 0, z), qd, sc.set(s * 1.2, s, s * 1.2));
          im.setMatrixAt(k, m);
          im.setColorAt(k, tint.setHSL(0.24 + rng() * 0.06, 0.45 + rng() * 0.2, 0.42 + rng() * 0.18));
          k++;
        }
        im.count = k;
        im.receiveShadow = q !== 'low';
        im.castShadow = false;
        im.instanceMatrix.needsUpdate = true;
        im.computeBoundingSphere();
        im.name = 'park-grass';
        this.group.add(im);
        this.grass.push(im);
      }
  }

  // ------------------------------------------------------------------ bushes + rocks (biomes)
  buildBushesAndRocks(L) {
    const q = this.q, rng = makeRng(77);
    const shadows = q !== 'low';
    const m = this._m, qd = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3();
    const park = L.cells.find((c) => c.district === 'park' && !c.thin);
    // bushes: along park paths
    const bushes = [];
    if (park) {
      const nb = q === 'high' ? 170 : q === 'medium' ? 110 : 60;
      for (let i = 0; i < nb * 3 && bushes.length < nb; i++) {
        const pp = L.parkPaths[(rng() * L.parkPaths.length) | 0];
        const t = rng();
        const x = pp.a.x + (pp.b.x - pp.a.x) * t, z = pp.a.z + (pp.b.z - pp.a.z) * t;
        const dx = pp.b.x - pp.a.x, dz = pp.b.z - pp.a.z, dl = Math.hypot(dx, dz);
        const side = rng() < 0.5 ? -1 : 1, off = pp.width / 2 + 1.0 + rng() * 1.5;
        const bx = x + (-dz / dl) * off * side, bz = z + (dx / dl) * off * side;
        if (Math.hypot(bx - L.parkPlaza.x, bz - L.parkPlaza.z) < L.parkPlaza.r + 2) continue;
        if (bx < park.x0 + C.SIDEWALK + 1 || bx > park.x1 - C.SIDEWALK - 1 || bz < park.z0 + C.SIDEWALK + 1 || bz > park.z1 - C.SIDEWALK - 1) continue;
        if (L.parkPaths.some((o) => distToSeg(bx, bz, o.a, o.b) < o.width / 2 + 0.7)) continue;
        if (L.trees.some((tr) => Math.hypot(tr.x - bx, tr.z - bz) < 1.6)) continue;
        bushes.push([bx, bz, 0.7 + rng() * 0.7]);
      }
    }
    if (bushes.length) {
      const mat = makeFoliageMaterial({ amp: 0.02, base: 0.3 }, this.shared, 'bush', { translucent: 0.4 });
      const im = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1), mat, bushes.length);
      const greens = [0x3e6a2a, 0x4f7d34, 0x5d6e2c, 0x3a5f33];
      bushes.forEach(([x, z, s], i) => {
        qd.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, rng() * 6.28);
        m.compose(p.set(x, s * 0.45, z), qd, sc.set(s * (1 + rng() * 0.4), s * 0.75, s * (1 + rng() * 0.4)));
        im.setMatrixAt(i, m);
        im.setColorAt(i, new THREE.Color(greens[(rng() * greens.length) | 0]));
      });
      im.castShadow = shadows;
      im.receiveShadow = shadows;
      im.computeBoundingSphere();
      im.name = 'bushes';
      this.group.add(im);
    }
    // rocks: riprap at the bay / river embankment feet (waterfront biome) + park boulders
    const rocks = [];
    const nr = q === 'high' ? 260 : q === 'medium' ? 170 : 90;
    const pierX = L.piers.map((pp) => [pp.x0 - 2, pp.x1 + 2]);
    const bridgeZ = L.bridges.map((b) => [b.z - b.deckWidth / 2 - 3, b.z + b.deckWidth / 2 + 3]);
    for (let i = 0; i < nr * 4 && rocks.length < nr; i++) {
      const r = rng();
      let x, z;
      if (r < 0.6) {
        x = -600 + rng() * 1200;
        if (x > C.RIVER_X0 - 1 && x < C.RIVER_X1 + 1) continue;
        if (pierX.some(([a, b]) => x > a && x < b)) continue;
        z = C.SHORE_Z + 0.6 + rng() * 2.2;
      } else {
        z = -600 + rng() * (C.SHORE_Z + 600);
        if (bridgeZ.some(([a, b]) => z > a && z < b)) continue;
        x = rng() < 0.5 ? C.RIVER_X0 + 0.6 + rng() * 2 : C.RIVER_X1 - 0.6 - rng() * 2;
      }
      rocks.push([x, C.WATER_LEVEL - 0.2 + rng() * 0.3, z, 0.7 + rng() * 1.3]);
    }
    if (park) for (let i = 0; i < 24; i++) {
      const x = park.x0 + 10 + rng() * (park.x1 - park.x0 - 20), z = park.z0 + 10 + rng() * (park.z1 - park.z0 - 20);
      if (L.parkPaths.some((o) => distToSeg(x, z, o.a, o.b) < o.width / 2 + 1)) continue;
      if (Math.hypot(x - L.parkPlaza.x, z - L.parkPlaza.z) < L.parkPlaza.r + 2) continue;
      rocks.push([x, -0.1, z, 0.4 + rng() * 0.7]);
    }
    if (rocks.length) {
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true });
      const im = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), mat, rocks.length);
      rocks.forEach(([x, y, z, s], i) => {
        qd.setFromEuler(new THREE.Euler(rng() * 3, rng() * 6.28, rng() * 3));
        m.compose(p.set(x, y, z), qd, sc.set(s * (0.9 + rng() * 0.5), s * (0.5 + rng() * 0.3), s * (0.9 + rng() * 0.5)));
        im.setMatrixAt(i, m);
        const v = 0.42 + rng() * 0.2;
        im.setColorAt(i, new THREE.Color(v, v * 0.98, v * 0.93));
      });
      im.castShadow = shadows;
      im.receiveShadow = shadows;
      im.computeBoundingSphere();
      im.name = 'rocks';
      this.group.add(im);
    }
  }

  update(dt) {
    const hero = this.game.hero;
    if (hero?.position && hero.velocity && this.trees.length) {
      const v = hero.velocity;
      const sp = v.length();
      if (sp > 30 && hero.position.y < 12) {
        const p = hero.position;
        const ahead = Math.min(sp * dt * 1.2, 6);
        const ax = p.x + (v.x / sp) * ahead, az = p.z + (v.z / sp) * ahead;
        const mx = (p.x + ax) / 2, mz = (p.z + az) / 2;
        for (const t of this.treesNear(mx, mz, ahead / 2 + 1.6)) {
          if (distToSeg(t.x, t.z, p, { x: ax, z: az }) > 1.5) continue;
          if (p.y > 7 * t.s) continue;
          this.snap(t, this._v.set(v.x, 0, v.z).normalize(), Math.min(sp / 40, 3));
        }
      }
    }
    for (let i = this.fallen.length - 1; i >= 0; i--) {
      const f = this.fallen[i];
      f.t += dt;
      if (f.t > 30 || f.g.position.y < -20) this._removeFallen(f);
    }
  }
}

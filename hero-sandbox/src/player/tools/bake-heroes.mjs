// Offline asset bake for public/assets/heroes/ (not imported by the game).
// Turns the CC0 Quaternius base bodies + Universal Animation Libraries into the game's heroes: paints an original
// suit into UV space, builds armour shells/emblems/props that skin with the body, bulks up Titan, and writes
// a small animation-only GLB.
//
//   mkdir bake && cd bake && npm i @gltf-transform/core@4 @gltf-transform/extensions@4 @gltf-transform/functions@4 \
//       sharp three@0.187 meshoptimizer
//   SRC=<folder holding the three Quaternius "[Standard]" packs> OUT=<repo>/public/assets/heroes \
//     NODE_PATH=$PWD/node_modules node <copy of this file inside bake/>
import { NodeIO, Document } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP, KHRMaterialsEmissiveStrength } from '@gltf-transform/extensions';
import { resample, quantize, prune, dedup, weld, simplify } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { readFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';

const SRC = process.env.SRC;
const OUT = process.env.OUT;
if (!SRC || !OUT) throw new Error('set SRC and OUT');
const CHAR = join(SRC, 'Universal Base Characters[Standard]/Universal Base Characters[Standard]');
const BODY = join(CHAR, 'Base Characters/Godot - UE');
const HAIR = join(CHAR, 'Hairstyles/Rigged to Head Bone/glTF (Godot -Unreal)');
const UAL = (n) => join(SRC, `Universal Animation Library${n === 2 ? ' 2' : ''}[Standard]/Universal Animation Library${n === 2 ? ' 2' : ''}[Standard]/Unreal-Godot/UAL${n}_Standard.glb`);
mkdirSync(OUT, { recursive: true });
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const V = THREE.Vector3;
const TAU = Math.PI * 2;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// ------------------------------------------------------------------ source loading
async function readNoImages(path) {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  delete json.images;
  delete json.textures;
  delete json.samplers;
  for (const m of json.materials ?? []) {
    delete m.normalTexture;
    delete m.occlusionTexture;
    delete m.emissiveTexture;
    delete m.pbrMetallicRoughness?.baseColorTexture;
    delete m.pbrMetallicRoughness?.metallicRoughnessTexture;
    delete m.extensions;
  }
  const resources = {};
  for (const b of json.buffers) resources[b.uri] = new Uint8Array(readFileSync(join(dirname(path), basename(b.uri))));
  return io.readJSON({ json, resources });
}

/** Skeleton of a base body: [{name,parent,t,q,s,world}] in skin joint order plus the non-joint ancestors. */
function readSkeleton(doc) {
  const skin = doc.getRoot().listSkins()[0];
  const parents = new Map();
  for (const n of doc.getRoot().listNodes()) for (const c of n.listChildren()) parents.set(c, n);
  return skin.listJoints().map((n) => {
    const p = parents.get(n);
    return {
      name: n.getName(),
      parent: p ? p.getName() : null,
      t: new V(...n.getTranslation()),
      q: new THREE.Quaternion(...n.getRotation()),
      s: new V(1, 1, 1),
      world: new THREE.Matrix4().fromArray(n.getWorldMatrix()),
      node: n,
      parentNode: p,
    };
  });
}

/** Mesh primitive -> plain arrays in model space, joints remapped by name to `names`. */
function readPrim(doc, meshName, names) {
  const node = doc.getRoot().listNodes().find((n) => n.getMesh() && n.getSkin() && (n.getName() === meshName || n.getMesh().getName() === meshName));
  if (!node) throw new Error('no mesh ' + meshName);
  const skin = node.getSkin();
  const joints = skin.listJoints();
  const ibm = skin.getInverseBindMatrices().getArray();
  const bind = joints.map((j, i) => new THREE.Matrix4().fromArray(j.getWorldMatrix()).multiply(new THREE.Matrix4().fromArray(ibm, i * 16)));
  const prim = node.getMesh().listPrimitives()[0];
  const acc = (k) => prim.getAttribute(k);
  const P = acc('POSITION'),
    N = acc('NORMAL'),
    U = acc('TEXCOORD_0'),
    J = acc('JOINTS_0'),
    W = acc('WEIGHTS_0');
  const verts = [];
  const tmp = new V();
  for (let i = 0; i < P.getCount(); i++) {
    const p = new V(...P.getElement(i, [])),
      n = new V(...N.getElement(i, []));
    const j = J.getElement(i, []),
      w = W.getElement(i, []);
    const sum = w[0] + w[1] + w[2] + w[3] || 1;
    const op = new V(),
      on = new V();
    const wm = {};
    for (let k = 0; k < 4; k++) {
      if (!w[k]) continue;
      const wk = w[k] / sum;
      const M = bind[j[k]];
      op.addScaledVector(tmp.copy(p).applyMatrix4(M), wk);
      on.addScaledVector(tmp.copy(n).transformDirection(M), wk);
      const id = names.indexOf(joints[j[k]].getName());
      wm[id] = (wm[id] ?? 0) + wk;
    }
    verts.push({ p: op, n: on.normalize(), uv: U ? U.getElement(i, []) : [0, 0], w: wm });
  }
  const idx = prim.getIndices() ? Array.from(prim.getIndices().getArray()) : verts.map((_, i) => i);
  return { verts, idx };
}

// ------------------------------------------------------------------ rig: bulk deformation
/** spec(name) -> { offset:[sx,sy,sz] multiplier of the joint's offset from its parent, radial: thickness factor } */
function bulkRig(skel, prims, spec) {
  const by = new Map(skel.map((j) => [j.name, j]));
  const pos = (j) => new V().setFromMatrixPosition(j.world);
  const oldP = skel.map(pos);
  const newP = new Map();
  const solve = (j) => {
    if (newP.has(j.name)) return newP.get(j.name);
    const par = by.get(j.parent);
    let out;
    if (!par) out = pos(j);
    else {
      const d = pos(j).sub(pos(par));
      const o = spec(j.name).offset;
      if (o) d.set(d.x * o[0], d.y * o[1], d.z * o[2]);
      out = solve(par).clone().add(d);
    }
    newP.set(j.name, out);
    return out;
  };
  skel.forEach(solve);
  // feet stay on the ground
  const lift = pos(by.get('ball_leaf_l')).y - newP.get('ball_leaf_l').y;
  for (const p of newP.values()) p.y += lift;
  const axis = skel.map((j, i) => {
    const main = {
      pelvis: 'spine_01',
      spine_01: 'spine_02',
      spine_02: 'spine_03',
      spine_03: 'neck_01',
      neck_01: 'Head',
      clavicle_l: 'upperarm_l',
      clavicle_r: 'upperarm_r',
      hand_l: 'middle_01_l',
      hand_r: 'middle_01_r',
    }[j.name];
    const child = main ? by.get(main) : skel.find((c) => c.parent === j.name);
    return child ? pos(child).sub(oldP[i]).normalize() : new V(0, 1, 0);
  });
  for (const prim of prims)
    for (const v of prim.verts) {
      const out = new V(),
        nn = new V();
      for (const [id, w] of Object.entries(v.w)) {
        const i = +id,
          j = skel[i];
        const sp = spec(j.name);
        const d = v.p.clone().sub(oldP[i]);
        const a = axis[i];
        const along = a.clone().multiplyScalar(d.dot(a));
        const rad = d.sub(along);
        const r = sp.radial ?? 1;
        const rz = sp.radialZ ?? r;
        rad.set(rad.x * r, rad.y * r, rad.z * rz);
        along.multiplyScalar(sp.along ?? 1);
        out.addScaledVector(along.add(rad).add(newP.get(j.name)), w);
        nn.addScaledVector(v.n.clone().set(v.n.x / r, v.n.y / r, v.n.z / rz).normalize(), w);
      }
      v.p.copy(out);
      v.n.copy(nn.normalize());
    }
  for (const j of skel) {
    const par = by.get(j.parent);
    const worldPos = newP.get(j.name);
    const m = j.world.clone();
    m.setPosition(worldPos);
    j.world = m;
    if (par) {
      const local = par.world.clone();
      local.setPosition(newP.get(par.name));
      const rel = local.invert().multiply(m);
      j.t.setFromMatrixPosition(rel);
    }
  }
}

// ------------------------------------------------------------------ noise
const hash = (x, y, z) => {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};
function noise(p, f) {
  const x = p.x * f,
    y = p.y * f,
    z = p.z * f;
  const ix = Math.floor(x),
    iy = Math.floor(y),
    iz = Math.floor(z);
  const fx = x - ix,
    fy = y - iy,
    fz = z - iz;
  const s = (t) => t * t * (3 - 2 * t);
  const l = (a, b, t) => a + (b - a) * t;
  const u = s(fx),
    v = s(fy),
    w = s(fz);
  return l(
    l(l(hash(ix, iy, iz), hash(ix + 1, iy, iz), u), l(hash(ix, iy + 1, iz), hash(ix + 1, iy + 1, iz), u), v),
    l(l(hash(ix, iy, iz + 1), hash(ix + 1, iy, iz + 1), u), l(hash(ix, iy + 1, iz + 1), hash(ix + 1, iy + 1, iz + 1), u), v),
    w,
  );
}
/** distance to the nearest Voronoi edge (cracks) */
function crack(p, f) {
  const x = p.x * f,
    y = p.y * f,
    z = p.z * f;
  const ix = Math.floor(x),
    iy = Math.floor(y),
    iz = Math.floor(z);
  let a = 9,
    b = 9;
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dz = -1; dz <= 1; dz++) {
        const cx = ix + dx,
          cy = iy + dy,
          cz = iz + dz;
        const d = Math.hypot(cx + hash(cx, cy, cz) - x, cy + hash(cy, cz, cx) - y, cz + hash(cz, cx, cy) - z);
        if (d < a) {
          b = a;
          a = d;
        } else if (d < b) b = d;
      }
  return b - a;
}

// ------------------------------------------------------------------ region helpers
const GROUPS = {
  head: /^Head/,
  neck: /^neck/,
  torso: /^(spine|clavicle)/,
  pelvis: /^(pelvis|root)/,
  upperarm: /^upperarm/,
  lowerarm: /^lowerarm/,
  hand: /^(hand|thumb|index|middle|ring|pinky)/,
  thigh: /^thigh/,
  calf: /^calf/,
  foot: /^(foot|ball)/,
};
const groupOf = (name) => Object.keys(GROUPS).find((k) => GROUPS[k].test(name)) ?? 'torso';
function groupWeights(w, skel) {
  const g = { head: 0, neck: 0, torso: 0, pelvis: 0, upperarm: 0, lowerarm: 0, hand: 0, thigh: 0, calf: 0, foot: 0 };
  for (const [id, x] of Object.entries(w)) g[groupOf(skel[+id].name)] += x;
  return g;
}

// ------------------------------------------------------------------ texture painting
const rgb = (hex) => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];

async function loadRaw(file, size) {
  const { data } = await sharp(file).resize(size, size).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return data;
}

/**
 * Rasterise the body in UV space and call paint(ctx) for every texel.
 * paint returns { c:[r,g,b], r:roughness, m:metal, e:[r,g,b], h:height(bumps, metres-ish), flat:0..1 (mute muscle normal) }
 */
async function paintTextures(prim, skel, J, paint, gender, size = 1024) {
  const N = size;
  const col = Buffer.alloc(N * N * 3),
    orm = Buffer.alloc(N * N * 3),
    emi = Buffer.alloc(N * N * 3),
    height = new Float32Array(N * N),
    flat = new Float32Array(N * N),
    mask = new Uint8Array(N * N);
  const skinTex = await loadRaw(join(BODY, gender === 'female' ? 'T_Superhero_Female_Dark_BaseColor.png' : 'T_Superhero_Male_Dark.png'), N);
  const nrm = await loadRaw(join(BODY, `T_Superhero_${gender === 'female' ? 'Female' : 'Male'}_Normal.png`), N);
  const gw = prim.verts.map((v) => groupWeights(v.w, skel));
  const keys = Object.keys(gw[0]);
  const p = new V(),
    n = new V();
  const g = {};
  for (let t = 0; t < prim.idx.length; t += 3) {
    const ia = prim.idx[t],
      ib = prim.idx[t + 1],
      ic = prim.idx[t + 2];
    const A = prim.verts[ia],
      B = prim.verts[ib],
      C = prim.verts[ic];
    const ax = A.uv[0] * N,
      ay = A.uv[1] * N,
      bx = B.uv[0] * N,
      by = B.uv[1] * N,
      cx = C.uv[0] * N,
      cy = C.uv[1] * N;
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-9) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 1)),
      x1 = Math.min(N - 1, Math.ceil(Math.max(ax, bx, cx) + 1));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 1)),
      y1 = Math.min(N - 1, Math.ceil(Math.max(ay, by, cy) + 1));
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const l1 = ((by - cy) * (x + 0.5 - cx) + (cx - bx) * (y + 0.5 - cy)) / den;
        const l2 = ((cy - ay) * (x + 0.5 - cx) + (ax - cx) * (y + 0.5 - cy)) / den;
        const l3 = 1 - l1 - l2;
        const inside = l1 >= -0.001 && l2 >= -0.001 && l3 >= -0.001;
        const o = y * N + x;
        if (!inside) {
          if (mask[o] || l1 < -0.25 || l2 < -0.25 || l3 < -0.25) continue;
        }
        p.set(0, 0, 0).addScaledVector(A.p, l1).addScaledVector(B.p, l2).addScaledVector(C.p, l3);
        n.set(0, 0, 0).addScaledVector(A.n, l1).addScaledVector(B.n, l2).addScaledVector(C.n, l3).normalize();
        for (const k of keys) g[k] = gw[ia][k] * l1 + gw[ib][k] * l2 + gw[ic][k] * l3;
        const skin = [skinTex[o * 3], skinTex[o * 3 + 1], skinTex[o * 3 + 2]];
        const r = paint({ p, n, g, skin, J });
        const i = o * 3;
        col[i] = r.c[0];
        col[i + 1] = r.c[1];
        col[i + 2] = r.c[2];
        orm[i] = 255;
        orm[i + 1] = clamp(r.r ?? 0.7, 0, 1) * 255;
        orm[i + 2] = clamp(r.m ?? 0, 0, 1) * 255;
        if (r.e) {
          emi[i] = r.e[0];
          emi[i + 1] = r.e[1];
          emi[i + 2] = r.e[2];
        }
        height[o] = r.h ?? 0;
        flat[o] = r.flat ?? 0;
        mask[o] = inside ? 2 : 1;
      }
  }
  // dilate into unused texels so mip-maps don't bleed
  for (let pass = 0; pass < 8; pass++) {
    const prev = mask.slice();
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        const o = y * N + x;
        if (prev[o]) continue;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const q = o + dy * N + dx;
          if (x + dx < 0 || x + dx >= N || y + dy < 0 || y + dy >= N || !prev[q]) continue;
          for (let k = 0; k < 3; k++) {
            col[o * 3 + k] = col[q * 3 + k];
            orm[o * 3 + k] = orm[q * 3 + k];
            emi[o * 3 + k] = emi[q * 3 + k];
          }
          height[o] = height[q];
          flat[o] = flat[q];
          mask[o] = 1;
          break;
        }
      }
  }
  // normal map = muscle normals (muted under rigid armour) + grooves/ridges from the painted height field
  const nm = Buffer.alloc(N * N * 3);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const o = y * N + x;
      const keep = 1 - flat[o];
      let nx = ((nrm[o * 3] / 255) * 2 - 1) * keep,
        ny = ((nrm[o * 3 + 1] / 255) * 2 - 1) * keep,
        nz = Math.max(0.2, (nrm[o * 3 + 2] / 255) * 2 - 1);
      const dx = height[y * N + Math.min(N - 1, x + 1)] - height[y * N + Math.max(0, x - 1)];
      const dy = height[Math.min(N - 1, y + 1) * N + x] - height[Math.max(0, y - 1) * N + x];
      if (mask[o]) {
        nx -= dx * 0.6;
        ny += dy * 0.6;
      }
      const l = Math.hypot(nx, ny, nz);
      nm[o * 3] = (nx / l) * 127.5 + 127.5;
      nm[o * 3 + 1] = (ny / l) * 127.5 + 127.5;
      nm[o * 3 + 2] = (nz / l) * 127.5 + 127.5;
    }
  const enc = (buf, s, q) => sharp(buf, { raw: { width: N, height: N, channels: 3 } }).resize(s, s).webp({ quality: q }).toBuffer();
  const hasEmit = emi.some((x) => x > 8);
  return {
    color: await enc(col, N, 88),
    normal: await enc(nm, N, 90),
    orm: await enc(orm, N / 2, 85),
    emissive: hasEmit ? await enc(emi, N / 2, 85) : null,
  };
}

// ------------------------------------------------------------------ armour shells (clipped + offset body surface)
function weldKey(p) {
  return `${Math.round(p.x * 4000)},${Math.round(p.y * 4000)},${Math.round(p.z * 4000)}`;
}
function smoothNormals(prim) {
  const acc = new Map();
  for (const v of prim.verts) {
    const k = weldKey(v.p);
    if (!acc.has(k)) acc.set(k, new V());
    acc.get(k).add(v.n);
  }
  for (const v of prim.verts) v.sn = acc.get(weldKey(v.p)).clone().normalize();
}
const lerpVert = (a, b, t) => {
  const w = {};
  for (const [k, x] of Object.entries(a.w)) w[k] = (w[k] ?? 0) + x * (1 - t);
  for (const [k, x] of Object.entries(b.w)) w[k] = (w[k] ?? 0) + x * t;
  return { p: a.p.clone().lerp(b.p, t), n: a.n.clone().lerp(b.n, t).normalize(), sn: a.sn.clone().lerp(b.sn, t).normalize(), w, uv: [a.uv[0] + (b.uv[0] - a.uv[0]) * t, a.uv[1] + (b.uv[1] - a.uv[1]) * t] };
};
/**
 * Offset copy of the body where sdf(p, n, groupWeights) > 0, with a side wall down to the skin.
 * offset: number | (p) => number. maxEdge subdivides first (for small emblems).
 */
function shell(prim, skel, sdf, offset, { maxEdge = 0, wall = true, double = false } = {}) {
  let tris = [];
  for (let t = 0; t < prim.idx.length; t += 3) tris.push([prim.verts[prim.idx[t]], prim.verts[prim.idx[t + 1]], prim.verts[prim.idx[t + 2]]]);
  const value = (v) => sdf(v.p, v.n, groupWeights(v.w, skel));
  if (maxEdge) {
    for (let pass = 0; pass < 4; pass++) {
      const next = [];
      for (const [a, b, c] of tris) {
        const big = Math.max(a.p.distanceTo(b.p), b.p.distanceTo(c.p), c.p.distanceTo(a.p));
        const reach = Math.max(value(a), value(b), value(c));
        if (big <= maxEdge || reach < -big) {
          next.push([a, b, c]);
          continue;
        }
        const ab = lerpVert(a, b, 0.5),
          bc = lerpVert(b, c, 0.5),
          ca = lerpVert(c, a, 0.5);
        next.push([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]);
      }
      tris = next;
    }
  }
  const out = { verts: [], idx: [] };
  const off = typeof offset === 'function' ? offset : () => offset;
  const map = new Map();
  const base = [];
  const add = (v, down) => {
    const k = weldKey(v.p) + (down ? 'd' : 'u');
    let i = map.get(k);
    if (i === undefined) {
      i = out.verts.length;
      map.set(k, i);
      out.verts.push({ p: v.p.clone().addScaledVector(v.sn, down ? 0.001 : off(v.p)), n: v.n.clone(), w: v.w, uv: v.uv });
      base[i] = v;
    }
    return i;
  };
  const edges = new Map();
  for (const tri of tris) {
    const s = tri.map(value);
    if (s.every((x) => x <= 0)) continue;
    const poly = [];
    for (let i = 0; i < 3; i++) {
      const a = tri[i],
        b = tri[(i + 1) % 3],
        sa = s[i],
        sb = s[(i + 1) % 3];
      if (sa > 0) poly.push(a);
      if (sa > 0 !== sb > 0) poly.push(lerpVert(a, b, sa / (sa - sb)));
    }
    if (poly.length < 3) continue;
    const ids = poly.map((v) => add(v, false));
    for (let i = 1; i < ids.length - 1; i++) {
      out.idx.push(ids[0], ids[i], ids[i + 1]);
      if (double) out.idx.push(ids[0], ids[i + 1], ids[i]);
    }
    for (let i = 0; i < ids.length; i++) {
      const a = ids[i],
        b = ids[(i + 1) % ids.length];
      if (a === b) continue;
      const k = a < b ? a + '_' + b : b + '_' + a;
      edges.set(k, edges.has(k) ? null : [a, b]);
    }
  }
  if (wall)
    for (const e of edges.values()) {
      if (!e) continue;
      const [a, b] = e;
      const pa = out.verts[a].p,
        pb = out.verts[b].p;
      const da = add(base[a], true),
        db = add(base[b], true);
      const nrm = pb.clone().sub(pa).cross(out.verts[a].n).normalize().negate();
      const i0 = out.verts.length;
      for (const id of [a, b, db, da]) out.verts.push({ ...out.verts[id], p: out.verts[id].p.clone(), n: nrm.clone() });
      out.idx.push(i0, i0 + 2, i0 + 1, i0, i0 + 3, i0 + 2);
    }
  return out;
}

/** Rigid three.js geometry stuck to one joint, placed in model space. */
function rigid(skel, joint, geo, { p = [0, 0, 0], r = [0, 0, 0], s = 1 } = {}) {
  const id = skel.findIndex((j) => j.name === joint);
  if (id < 0) throw new Error('joint ' + joint);
  const m = new THREE.Matrix4().compose(new V(...p), new THREE.Quaternion().setFromEuler(new THREE.Euler(...r)), Array.isArray(s) ? new V(...s) : new V(s, s, s));
  const g = geo.clone().applyMatrix4(m);
  const pos = g.attributes.position,
    nor = g.attributes.normal;
  const verts = [];
  for (let i = 0; i < pos.count; i++) verts.push({ p: new V().fromBufferAttribute(pos, i), n: new V().fromBufferAttribute(nor, i), w: { [id]: 1 }, uv: [0, 0] });
  const idx = g.index ? Array.from(g.index.array) : verts.map((_, i) => i);
  return { verts, idx };
}
const merge = (list) => {
  const out = { verts: [], idx: [] };
  for (const g of list) {
    const o = out.verts.length;
    out.verts.push(...g.verts);
    for (const i of g.idx) out.idx.push(o + i);
  }
  return out;
};

// ------------------------------------------------------------------ output
function writeGLB(file, skel, parts, anchors = [], extraSimplify = 0) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene('hero');
  const nodes = new Map();
  for (const j of skel) nodes.set(j.name, doc.createNode(j.name).setTranslation(j.t.toArray()).setRotation(j.q.toArray()));
  const armature = doc.createNode('Armature');
  scene.addChild(armature);
  // non-joint "root" transform: joints whose parent is not a joint hang from the armature with their own transform
  for (const j of skel) (nodes.get(j.parent) ?? armature).addChild(nodes.get(j.name));
  const world = new Map();
  const solve = (j) => {
    if (world.has(j.name)) return world.get(j.name);
    const par = skel.find((x) => x.name === j.parent);
    const m = new THREE.Matrix4().compose(j.t, j.q, new V(1, 1, 1));
    if (par) m.premultiply(solve(par));
    world.set(j.name, m);
    return m;
  };
  const skin = doc.createSkin();
  const ibm = new Float32Array(skel.length * 16);
  skel.forEach((j, i) => {
    skin.addJoint(nodes.get(j.name));
    solve(j).clone().invert().toArray(ibm, i * 16);
  });
  skin.setInverseBindMatrices(doc.createAccessor().setType('MAT4').setArray(ibm).setBuffer(buffer));
  for (const a of anchors) {
    // anchor position given in model space
    const local = new V(...a.p).applyMatrix4(world.get(a.joint).clone().invert());
    nodes.get(a.joint).addChild(doc.createNode('anchor_' + a.name).setTranslation(local.toArray()));
  }
  const webp = doc.createExtension(EXTTextureWebP).setRequired(true);
  void webp;
  const emissiveStrength = doc.createExtension(KHRMaterialsEmissiveStrength);
  const tex = (data, name) => doc.createTexture(name).setImage(data).setMimeType('image/webp');
  for (const part of parts) {
    const { geo, mat, name } = part;
    if (!geo.idx.length) continue;
    const m = doc
      .createMaterial(name)
      .setRoughnessFactor(mat.rough ?? 1)
      .setMetallicFactor(mat.metal ?? 1);
    const c = new THREE.Color(mat.color ?? 0xffffff);
    m.setBaseColorFactor([c.r, c.g, c.b, 1]);
    if (mat.maps) {
      m.setBaseColorTexture(tex(mat.maps.color, name + 'Color'));
      m.setNormalTexture(tex(mat.maps.normal, name + 'Normal'));
      const orm = tex(mat.maps.orm, name + 'ORM');
      m.setMetallicRoughnessTexture(orm);
      if (mat.maps.emissive) {
        m.setEmissiveTexture(tex(mat.maps.emissive, name + 'Emissive'));
        m.setEmissiveFactor([1, 1, 1]);
      }
    }
    if (mat.colorMap) m.setBaseColorTexture(tex(mat.colorMap, name + 'Color'));
    if (mat.emissive !== undefined) {
      const e = new THREE.Color(mat.emissive);
      m.setEmissiveFactor([e.r, e.g, e.b]);
    }
    if (mat.strength) m.setExtension('KHR_materials_emissive_strength', emissiveStrength.createEmissiveStrength().setEmissiveStrength(mat.strength));
    const n = geo.verts.length;
    const P = new Float32Array(n * 3),
      N = new Float32Array(n * 3),
      U = new Float32Array(n * 2),
      J = new Uint8Array(n * 4),
      W = new Uint8Array(n * 4);
    geo.verts.forEach((v, i) => {
      v.p.toArray(P, i * 3);
      v.n.toArray(N, i * 3);
      U[i * 2] = v.uv[0];
      U[i * 2 + 1] = v.uv[1];
      const top = Object.entries(v.w)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);
      const sum = top.reduce((s, x) => s + x[1], 0) || 1;
      let used = 0;
      top.forEach(([id, w], k) => {
        J[i * 4 + k] = +id;
        W[i * 4 + k] = Math.round((w / sum) * 255);
        used += W[i * 4 + k];
      });
      W[i * 4] += 255 - used;
    });
    const acc = (type, arr, norm = false) => doc.createAccessor().setType(type).setArray(arr).setNormalized(norm).setBuffer(buffer);
    const prim = doc
      .createPrimitive()
      .setMaterial(m)
      .setIndices(acc('SCALAR', n > 65535 ? new Uint32Array(geo.idx) : new Uint16Array(geo.idx)))
      .setAttribute('POSITION', acc('VEC3', P))
      .setAttribute('NORMAL', acc('VEC3', N))
      .setAttribute('JOINTS_0', acc('VEC4', J))
      .setAttribute('WEIGHTS_0', acc('VEC4', W, true));
    if (mat.maps || mat.colorMap) prim.setAttribute('TEXCOORD_0', acc('VEC2', U));
    const mesh = doc.createMesh(name).addPrimitive(prim);
    scene.addChild(doc.createNode(name).setMesh(mesh).setSkin(skin));
  }
  return doc;
}
async function save(doc, file) {
  await io.write(join(OUT, file), doc);
  console.log(file, (statSync(join(OUT, file)).size / 1024).toFixed(0), 'KB');
}

// ------------------------------------------------------------------ base data
async function loadBase(gender, { hair } = {}) {
  const G = gender === 'female' ? 'Female' : 'Male';
  const doc = await readNoImages(join(BODY, `Superhero_${G}_FullBody.gltf`));
  const skel = readSkeleton(doc);
  const names = skel.map((j) => j.name);
  const meshNames = doc
    .getRoot()
    .listNodes()
    .filter((n) => n.getMesh())
    .map((n) => n.getName());
  const bodyName = meshNames.find((n) => /^super/i.test(n));
  const body = readPrim(doc, bodyName, names);
  const eyes = readPrim(doc, meshNames.find((n) => /^eyes/i.test(n)), names);
  const brows = readPrim(doc, meshNames.find((n) => /^eyebrow/i.test(n)), names);
  let hairPrim = null;
  if (hair) {
    const h = await readNoImages(join(HAIR, hair + '.gltf'));
    hairPrim = readPrim(h, hair, names);
  }
  // the non-joint parents (Armature) are identity; keep "root" rotation as its local transform
  return { skel, body, eyes, brows, hair: hairPrim, gender };
}
const jointPos = (skel) => Object.fromEntries(skel.map((j) => [j.name, new V().setFromMatrixPosition(j.world)]));

async function eyeMap() {
  return sharp(join(BODY, 'T_Eye_Brown.png')).resize(128, 128).webp({ quality: 90 }).toBuffer();
}
async function hairMap(tint) {
  const t = rgb(tint);
  const { data, info } = await sharp(join(HAIR, 'T_Hair_1_BaseColor.png')).resize(256, 256).removeAlpha().greyscale().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += info.channels) for (let k = 0; k < 3; k++) data[i + k] = clamp((data[i + k] / 140) * t[k], 0, 255);
  return sharp(data, { raw: info }).webp({ quality: 85 }).toBuffer();
}

const box = (w, h, d, r = 0.01) => new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w / 2 - 1e-4, h / 2 - 1e-4, d / 2 - 1e-4));
const cyl = (rt, rb, h, seg = 12) => new THREE.CylinderGeometry(rt, rb, h, seg);
const sph = (r, w = 10, h = 8) => new THREE.SphereGeometry(r, w, h);
const torus = (R, r, a = TAU, seg = 20) => new THREE.TorusGeometry(R, r, 6, seg, a);

/** 2D signed distance (positive inside) for a polygon given as [x,y] points. */
function poly2(x, y, pts) {
  let inside = false,
    d = 1e9;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[i],
      [bx, by] = pts[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    const ex = bx - ax,
      ey = by - ay;
    const t = clamp(((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey || 1), 0, 1);
    d = Math.min(d, Math.hypot(x - ax - ex * t, y - ay - ey * t));
  }
  return inside ? d : -d;
}
const star = (cx, cy, n, R, r) => Array.from({ length: n * 2 }, (_, i) => [cx + Math.sin((i / (n * 2)) * TAU) * (i % 2 ? r : R), cy + Math.cos((i / (n * 2)) * TAU) * (i % 2 ? r : R)]);
const band = (v, lo, hi) => Math.min(v - lo, hi - v);

// ------------------------------------------------------------------ shared face paint
const skinPaint = (skin, tone = 1) => ({ c: [skin[0] * tone, skin[1] * tone * 1.01, skin[2] * tone * 1.03], r: 0.55, m: 0 });
const weave = (p, k = 1) => 1 - 0.06 * k * (noise(p, 260) - 0.5) * 2;
const shade = (c, k) => [clamp(c[0] * k, 0, 255), clamp(c[1] * k, 0, 255), clamp(c[2] * k, 0, 255)];

// ================================================================== PARAGON
async function paragon() {
  const b = await loadBase('male', { hair: 'Hair_SimpleParted' });
  const J = jointPos(b.skel);
  smoothNormals(b.body);
  const chestY = 1.405;
  const shieldPts = [
    [0, chestY + 0.085],
    [0.092, chestY + 0.058],
    [0.082, chestY - 0.028],
    [0, chestY - 0.098],
    [-0.082, chestY - 0.028],
    [-0.092, chestY + 0.058],
  ];
  const sunPts = star(0, chestY + 0.002, 12, 0.062, 0.036);
  const NAVY = rgb(0x1a2c6b),
    DARK = rgb(0x0d1840),
    WHITE = rgb(0xe8ecf4),
    GOLD = rgb(0xe9ae2e);
  const gold = (h = 0.6) => ({ c: GOLD, r: 0.3, m: 0.85, h, flat: 0.5 });
  const paint = ({ p, n, g, skin }) => {
    const ax = Math.abs(p.x);
    // face + neck skin (suit collar at the base of the neck)
    if ((g.head > 0.5 || g.neck > 0.5) && p.y > 1.548 + 0.02 * smooth(0, 0.08, p.z)) return skinPaint(skin);
    let c = NAVY,
      r = 0.5,
      m = 0.15,
      h = 0,
      flat = 0;
    const front = n.z > 0;
    // darker side panels and inner arms, following the V-taper
    const flank = ax - (0.085 + (p.y - 1.0) * 0.2);
    if (flank > 0 && p.y > 0.98 && p.y < 1.38 && g.upperarm < 0.4) c = DARK;
    if ((g.thigh > 0.4 || g.calf > 0.4) && (ax - J.thigh_l.x) * 1 > 0.035) c = DARK;
    if (g.upperarm > 0.5 && p.y < J.upperarm_l.y - 0.03) c = DARK;
    c = shade(c, weave(p));
    // gold piping: panel borders
    if (Math.abs(flank) < 0.006 && p.y > 0.99 && p.y < 1.37 && g.upperarm < 0.4) return gold();
    // shoulder yoke line
    const yoke = p.y - (1.47 + ax * 0.02 - 0.34 * ax);
    if (g.torso > 0.3 && front && Math.abs(yoke) < 0.0065 && ax < 0.2 && ax > 0.075) return gold();
    // gauntlets and boots
    if (ax > J.lowerarm_l.x + 0.07 && p.y > 1.2) {
      if (ax < J.lowerarm_l.x + 0.085) return gold();
      return { c: shade(WHITE, weave(p, 0.5)), r: 0.28, m: 0.05, flat: 0.3 };
    }
    const bootTop = 0.4 + 0.05 * clamp(n.z, 0, 1);
    if (p.y < bootTop) {
      if (p.y > bootTop - 0.018) return gold();
      if (p.y < 0.022) return { c: DARK, r: 0.7, m: 0, flat: 1, h: -0.4 };
      return { c: shade(WHITE, weave(p, 0.5)), r: 0.28, m: 0.05, flat: 0.65 };
    }
    // belt + sun buckle
    if (p.y > 0.992 && p.y < 1.043 && g.upperarm + g.hand < 0.3) {
      const buckle = poly2(p.x, p.y, star(0, 1.018, 8, 0.02, 0.011));
      if (front && buckle > 0) return { c: WHITE, r: 0.3, m: 0.1, h: 1.2, flat: 1 };
      return { ...gold(p.y > 1.0 && p.y < 1.036 ? 0.9 : 0.2), c: front && ax < 0.045 ? shade(GOLD, 1.08) : GOLD };
    }
    // chest badge
    if (front && g.torso > 0.3) {
      const s = poly2(p.x, p.y, shieldPts);
      if (s > -0.011) {
        if (s < 0) return gold(1);
        if (Math.hypot(p.x, p.y - chestY - 0.002) < 0.017) return { c: WHITE, r: 0.25, m: 0.1, h: 2.4, flat: 1 };
        if (poly2(p.x, p.y, sunPts) > 0) return gold(1.9);
        return { c: WHITE, r: 0.3, m: 0.05, h: 1, flat: 0.9 };
      }
    }
    return { c, r, m, h, flat };
  };
  const maps = await paintTextures(b.body, b.skel, J, paint, 'male');
  // raised pieces: gauntlet + boot cuffs, belt, badge
  const cuffs = merge([
    shell(b.body, b.skel, (p) => band(Math.abs(p.x), J.lowerarm_l.x + 0.072, J.lowerarm_l.x + 0.096) + (p.y > 1.2 ? 0 : -1), 0.014),
    shell(b.body, b.skel, (p) => band(p.y, 0.388, 0.414), 0.013),
    shell(b.body, b.skel, (p, n, g) => Math.min(band(p.y, 0.996, 1.04), 0.3 - g.hand - g.upperarm), 0.01),
  ]);
  const emblem = shell(b.body, b.skel, (p, n) => (n.z > 0.3 && p.y > 1.2 ? poly2(p.x, p.y, star(0, chestY + 0.002, 12, 0.062, 0.036)) : -1), 0.009, { maxEdge: 0.011 });
  const disc = (x, y, r, off) => shell(b.body, b.skel, (p, n) => (n.z > 0.2 ? r - Math.hypot(p.x - x, p.y - y) : -1), off, { maxEdge: 0.008 });
  const core = disc(0, chestY + 0.002, 0.017, 0.013);
  const clasps = merge([disc(0.108, 1.49, 0.02, 0.012), disc(-0.108, 1.49, 0.02, 0.012)]);
  const parts = [
    { name: 'body', geo: b.body, mat: { maps } },
    { name: 'trim', geo: merge([cuffs, emblem, clasps]), mat: { color: 0xe9ae2e, rough: 0.28, metal: 0.9, emissive: 0x2a1800 } },
    { name: 'white', geo: core, mat: { color: 0xeef1f7, rough: 0.25, metal: 0.1 } },
    { name: 'eyes', geo: b.eyes, mat: { colorMap: await eyeMap(), rough: 0.25, metal: 0 } },
    { name: 'hair', geo: merge([b.hair, b.brows]), mat: { colorMap: await hairMap(0x2a1d15), rough: 0.55, metal: 0.05 } },
  ];
  const eyeY = 1.699;
  await save(
    writeGLB('paragon', b.skel, parts, [
      { name: 'eyeL', joint: 'Head', p: [0.031, eyeY, 0.092] },
      { name: 'eyeR', joint: 'Head', p: [-0.031, eyeY, 0.092] },
    ]),
    'paragon.glb',
  );
  return b;
}

// ================================================================== VOLT
async function volt() {
  const b = await loadBase('female');
  const J = jointPos(b.skel);
  smoothNormals(b.body);
  const eyeY = 1.657;
  const BASE = rgb(0x262b33),
    PANEL = rgb(0x49525f),
    CYAN = rgb(0x33e6ff),
    HOT = rgb(0x1fb8d8);
  const seam = { c: shade(CYAN, 0.9), r: 0.3, m: 0.2, e: HOT, h: -0.6, flat: 1 };
  const chev = (y0, w) => [
    [-w, y0 + w * 0.75],
    [-w + 0.03, y0 + w * 0.75],
    [0, y0 + 0.018],
    [w - 0.03, y0 + w * 0.75],
    [w, y0 + w * 0.75],
    [0, y0 - 0.02],
  ];
  const paint = ({ p, n, g, skin }) => {
    const ax = Math.abs(p.x);
    const front = n.z > 0;
    // cowl with an open lower face
    if ((g.head > 0.5 || g.neck > 0.6) && p.z > 0.035 && p.y > 1.565 && p.y < eyeY - 0.024 - ax * 0.12 && ax < 0.064) return skinPaint(skin);
    let c = BASE,
      r = 0.42,
      m = 0.4;
    // hex micro-texture
    const hx = Math.abs(((p.x * 60 + (Math.floor(p.y * 52) % 2) * 0.5) % 1) - 0.5),
      hy = Math.abs(((p.y * 52) % 1) - 0.5);
    let h = hx > 0.42 || hy > 0.42 ? -0.12 : 0;
    // graphite panels: abdomen, outer thighs, forearms
    const abs = poly2(p.x, p.y, [
      [-0.075, 1.25],
      [0.075, 1.25],
      [0.045, 1.04],
      [-0.045, 1.04],
    ]);
    if (front && g.torso + g.pelvis > 0.5 && abs > 0) {
      c = PANEL;
      h = Math.abs(((p.y * 16) % 1) - 0.5) > 0.44 ? -1 : 0.2;
      m = 0.6;
      r = 0.3;
    }
    const side = ax - J.thigh_l.x;
    // glowing seams: legs, arms, flanks, spine, belt
    if ((g.thigh > 0.4 || g.calf > 0.4) && Math.abs(p.z - (J.thigh_l.z + 0.005)) < 0.0075 && side > 0.02) return seam;
    if ((g.upperarm > 0.4 || g.lowerarm > 0.4) && Math.abs(p.z - (J.upperarm_l.z + 0.004)) < 0.006 && n.y > 0.5) return seam;
    if (g.torso + g.pelvis > 0.6 && p.y > 1.03 && p.y < 1.36 && Math.abs(ax - (0.07 + (p.y - 1.0) * 0.16)) < 0.0055) return seam;
    if (!front && ax < 0.006 && p.y > 1.0 && p.y < 1.45) return seam;
    if (p.y > 0.985 && p.y < 0.996 && g.hand < 0.3) return seam;
    if (front && g.torso > 0.3) {
      if (poly2(p.x, p.y, chev(1.335, 0.098)) > 0 || poly2(p.x, p.y, chev(1.29, 0.062)) > 0) return { ...seam, h: 1.5 };
    }
    // boots, gloves
    if (p.y < 0.3) {
      c = PANEL;
      m = 0.65;
      r = 0.26;
      if (p.y < 0.02) return seam;
      if (p.y > 0.285) return seam;
    }
    if (ax > J.hand_l.x - 0.03 && p.y > 1.2) {
      c = PANEL;
      m = 0.6;
      r = 0.3;
    }
    if (g.head > 0.5 && p.y > eyeY - 0.03) {
      c = shade(BASE, 1.12);
      r = 0.28;
      m = 0.55;
      if (ax < 0.007 && p.y > eyeY + 0.03) return seam;
    }
    return { c: shade(c, weave(p, 0.5)), r, m, h, flat: p.y < 0.3 ? 0.6 : 0 };
  };
  const maps = await paintTextures(b.body, b.skel, J, paint, 'female');
  const panel = merge([
    // shoulder caps, shin guards, forearm guards
    shell(b.body, b.skel, (p, n, g) => Math.min(band(Math.abs(p.x), J.upperarm_l.x - 0.05, J.upperarm_l.x + 0.07), n.y * 0.1 - 0.025, p.y - J.upperarm_l.y), 0.016),
    shell(b.body, b.skel, (p, n, g) => Math.min(band(p.y, 0.14, 0.47 - 0.6 * Math.abs(Math.abs(p.x) - J.calf_l.x)), (n.z - 0.45) * 0.1, g.calf - 0.4), 0.012),
    shell(b.body, b.skel, (p, n, g) => Math.min(band(Math.abs(p.x), J.lowerarm_l.x + 0.05, J.hand_l.x - 0.04), p.y - J.lowerarm_l.y + 0.012, p.y - 1.2), 0.012),
    ...[-1, 1].map((s) => rigid(b.skel, s > 0 ? 'foot_l' : 'foot_r', box(0.014, 0.07, 0.09, 0.006), { p: [s * J.foot_l.x, 0.1, J.foot_l.z - 0.075], r: [-0.45, 0, 0] })),
  ]);
  const visorGeo = merge([
    // wrap-around visor
    shell(b.body, b.skel, (p, n, g) => Math.min(band(p.y, eyeY - 0.013, eyeY + 0.014), p.z - 0.005, g.head - 0.5), 0.02, { maxEdge: 0.012 }),
  ]);
  const glow = merge([
    // swept temple fins
    ...[-1, 1].map((s) => rigid(b.skel, 'Head', new THREE.ConeGeometry(0.018, 0.17, 4), { p: [s * 0.088, eyeY + 0.042, -0.045], r: [-Math.PI / 2 - 0.45, 0, -s * 0.18] })),
  ]);
  const parts = [
    { name: 'body', geo: b.body, mat: { maps } },
    { name: 'panel', geo: panel, mat: { color: 0x555f6e, rough: 0.28, metal: 0.75 } },
    { name: 'visor', geo: visorGeo, mat: { color: 0x0b3138, rough: 0.12, metal: 0.6, emissive: 0x2ad4f0, strength: 0.75 } },
    { name: 'glow', geo: glow, mat: { color: 0x0a4a55, rough: 0.2, metal: 0.3, emissive: 0x33e6ff, strength: 2.2 } },
  ];
  await save(writeGLB('volt', b.skel, parts, []), 'volt.glb');
}

// ================================================================== TITAN
async function titan() {
  const b = await loadBase('male');
  const spec = (n) => {
    if (n === 'pelvis') return { radial: 1.22 };
    if (n === 'spine_01') return { radial: 1.25 };
    if (n === 'spine_02') return { radial: 1.36, radialZ: 1.42 };
    if (n === 'spine_03') return { radial: 1.42, radialZ: 1.55 };
    if (n.startsWith('clavicle')) return { radial: 1.45, offset: [1.6, 1, 1] };
    if (n === 'neck_01') return { radial: 1.6, offset: [1, 0.94, 1] };
    if (n === 'Head') return { radial: 0.96, along: 0.96, offset: [1, 0.55, 2.4] };
    if (n.startsWith('upperarm')) return { radial: 1.9, offset: [1.45, 1, 1] };
    if (n.startsWith('lowerarm')) return { radial: 1.95, offset: [1.06, 1, 1] };
    if (n.startsWith('hand')) return { radial: 1.6, along: 1.45, offset: [1.1, 1, 1] };
    if (/^(thumb|index|middle|ring|pinky)/.test(n)) return { radial: 1.6, along: 1.35, offset: [1.4, 1.4, 1.4] };
    if (n.startsWith('thigh')) return { radial: 1.4, offset: [1.45, 1, 1] };
    if (n.startsWith('calf')) return { radial: 1.55 };
    if (/^(foot|ball)/.test(n)) return { radial: 1.45, along: 1.15, offset: /ball/.test(n) ? [1.2, 1.15, 1.2] : null };
    return {};
  };
  bulkRig(b.skel, [b.body, b.eyes, b.brows], spec);
  const J = jointPos(b.skel);
  // heavy brow + jaw
  const eyeY = J.Head.y + 0.099;
  for (const v of b.body.verts) {
    const hw = v.w[b.skel.findIndex((j) => j.name === 'Head')] ?? 0;
    if (hw < 0.5 || v.p.z < J.Head.z + 0.04) continue;
    v.p.z += 0.02 * Math.exp(-(((v.p.y - eyeY - 0.022) / 0.012) ** 2)) * hw;
    v.p.x *= 1 + 0.22 * Math.exp(-(((v.p.y - eyeY + 0.085) / 0.03) ** 2)) * hw;
  }
  smoothNormals(b.body);
  const top = J.spine_03.y;
  const waist = J.pelvis.y + 0.085;
  const knee = J.calf_l.y;
  const SKIN = rgb(0x6d7079),
    CLOTH = rgb(0x2a2521),
    LEATHER = rgb(0x4b3526);
  const paint = ({ p, n, g, skin }) => {
    const ax = Math.abs(p.x);
    // trousers + wraps
    const hem = knee - 0.04 + 0.05 * (noise(p, 24) - 0.5);
    if (p.y < waist && p.y > hem && g.hand + g.lowerarm < 0.3) {
      const fold = noise({ x: p.x * 0.4, y: p.y * 3, z: p.z * 0.4 }, 22);
      return { c: shade(CLOTH, 0.75 + fold * 0.55), r: 0.92, m: 0, h: fold * 1.4 + noise(p, 200) * 0.25, flat: 0.7 };
    }
    if (p.y < knee - 0.08 && p.y > 0.14 && g.calf > 0.4) {
      const w = (p.y * 22 + p.x * 3 + p.z * 4) % 1;
      if (p.y < 0.36) return { c: shade(LEATHER, 0.8 + 0.4 * noise(p, 40)), r: 0.85, h: Math.sin(w * Math.PI) * 1.6, flat: 1 };
    }
    // wrapped fists
    if (ax > J.hand_l.x - 0.07 && p.y > 1.1 && ax < J.hand_l.x + 0.06) {
      const w = (ax * 34 + p.y * 9) % 1;
      return { c: shade(LEATHER, 0.75 + 0.35 * noise(p, 60)), r: 0.85, h: Math.sin(w * Math.PI) * 1.2, flat: 0.8 };
    }
    // stone-like slate hide: shading from the source skin keeps the muscle definition readable
    const lum = (skin[0] + skin[1] + skin[2]) / 3 / 135;
    const mott = 0.82 + 0.3 * noise(p, 14) + 0.16 * (noise(p, 70) - 0.5);
    let c = shade(SKIN, mott * (0.65 + 0.35 * lum));
    // molten cracks radiating from chest, shoulders and fists
    const heat = Math.max(
      smooth(0.42, 0.1, Math.hypot(p.x, p.y - top + 0.02)),
      smooth(0.3, 0.05, Math.abs(ax - J.upperarm_l.x - 0.08)) * (p.y > 1.2 ? 0.85 : 0),
      smooth(0.22, 0.04, Math.abs(ax - J.hand_l.x + 0.12)) * (p.y > 1.1 ? 1 : 0),
      smooth(0.25, 0.02, Math.abs(p.y - 0.42)) * 0.45,
      smooth(0.62, 0.85, noise(p, 4.2)) * 0.8,
    );
    const warp = { x: p.x + 0.035 * (noise(p, 19) - 0.5), y: p.y + 0.035 * (noise(p, 23) - 0.5), z: p.z + 0.035 * (noise(p, 29) - 0.5) };
    const d = crack(warp, 9.5);
    const head = g.head > 0.5;
    let e = null,
      h = noise(p, 45) * 0.7 + noise(p, 120) * 0.3;
    if (d < 0.11 && !head) {
      h -= 1.2 * (1 - d / 0.11);
      c = shade(c, 0.45 + 0.4 * (d / 0.11));
      const k = smooth(0.075, 0.012, d) * smooth(0.12, 0.65, heat);
      if (k > 0.02) {
        e = [255 * k, 115 * k * k + 20 * k, 10 * k];
        c = shade(c, 1 - 0.4 * k);
      }
    }
    if (head) c = shade(c, p.y < eyeY - 0.045 && p.z > J.Head.z ? 0.62 : 1);
    return { c, r: 0.72, m: 0.08, h, e };
  };
  const maps = await paintTextures(b.body, b.skel, J, paint, 'male');
  const ux = J.upperarm_l.x,
    lx = J.lowerarm_l.x,
    hx = J.hand_l.x;
  const bracer = (side) => shell(b.body, b.skel, (p) => (p.x * side > 0 && p.y > 1.1 ? band(Math.abs(p.x), lx + 0.075, hx - 0.075) : -1), 0.028);
  const scrap = merge([
    bracer(1),
    bracer(-1),
    // salvaged left pauldron: two layered plates
    shell(b.body, b.skel, (p, n) => Math.min(p.x - (ux - 0.1), ux + 0.12 - p.x, p.y - J.upperarm_l.y - 0.015 + 0.4 * (p.x - ux)), 0.05),
    shell(b.body, b.skel, (p, n) => Math.min(p.x - (ux + 0.02), ux + 0.17 - p.x, p.y - J.upperarm_l.y + 0.04), 0.028),
    // ridged bands across the pauldron
    ...[-0.035, 0.05].map((o) => shell(b.body, b.skel, (p) => Math.min(band(p.x, ux + o - 0.011, ux + o + 0.011), p.y - J.upperarm_l.y - 0.015 + 0.4 * (p.x - ux)), 0.064, { maxEdge: 0.02 })),
    // belt
    shell(b.body, b.skel, (p, n, g) => Math.min(band(p.y, waist - 0.05, waist + 0.035), 0.3 - g.hand - g.lowerarm), 0.024),
    rigid(b.skel, 'pelvis', box(0.14, 0.11, 0.04, 0.012), { p: [0, waist - 0.008, J.pelvis.z + 0.185] }),
  ]);
  const rust = [];
  for (const s of [-1, 1])
    for (const x of [lx + 0.1, hx - 0.1])
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * TAU;
        rust.push(rigid(b.skel, s > 0 ? 'lowerarm_l' : 'lowerarm_r', sph(0.017, 8, 6), { p: [s * x, J.lowerarm_l.y + Math.cos(a) * 0.112, J.lowerarm_l.z + Math.sin(a) * 0.105] }));
      }
  // spikes on the pauldron + ring sigil + chain strap from shoulder to hip
  for (let i = 0; i < 3; i++) rust.push(rigid(b.skel, 'upperarm_l', new THREE.ConeGeometry(0.032, 0.11, 6), { p: [ux - 0.04 + i * 0.075, J.upperarm_l.y + 0.175 - i * 0.012, J.upperarm_l.z - 0.01], r: [0, 0, -0.15 - i * 0.2] }));
  rust.push(rigid(b.skel, 'pelvis', torus(0.033, 0.01), { p: [0, waist - 0.008, J.pelvis.z + 0.21] }));
  const front = (x, y) => {
    let z = -9;
    for (const v of b.body.verts) if (Math.abs(v.p.x - x) < 0.06 && Math.abs(v.p.y - y) < 0.05 && v.p.z > z) z = v.p.z;
    return z;
  };
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    const x = 0.23 - 0.43 * t,
      y = top + 0.14 - (top + 0.14 - waist - 0.02) * t;
    rust.push(rigid(b.skel, t < 0.4 ? 'spine_03' : t < 0.68 ? 'spine_02' : 'spine_01', torus(0.026, 0.0085, TAU, 10), { p: [x, y, front(x, y) + 0.012], r: [0, i % 2 ? 1.2 : 0, 0.75], s: [1.4, 0.9, 1] }));
  }
  const eyes = merge([-1, 1].map((s) => rigid(b.skel, 'Head', sph(0.0125, 8, 6), { p: [s * 0.03, eyeY, J.Head.z + 0.094] })));
  const parts = [
    { name: 'body', geo: b.body, mat: { maps } },
    { name: 'scrap', geo: scrap, mat: { color: 0x6b5d50, rough: 0.48, metal: 0.82 } },
    { name: 'rust', geo: merge(rust), mat: { color: 0x8a5530, rough: 0.66, metal: 0.6 } },
    { name: 'eye', geo: eyes, mat: { color: 0xffa040, rough: 0.3, metal: 0, emissive: 0xff7a1a, strength: 2 } },
  ];
  await save(writeGLB('titan', b.skel, parts, []), 'titan.glb');
}

// ================================================================== VANGUARD
async function vanguard() {
  const b = await loadBase('male');
  const J = jointPos(b.skel);
  smoothNormals(b.body);
  const UNDER = rgb(0x171a20);
  const paint = ({ p, g }) => {
    // ribbed flexible undersuit
    const rib = Math.abs(((p.y * 70) % 1) - 0.5);
    const hx = Math.abs(((p.x * 48 + (Math.floor(p.y * 40) % 2) * 0.5) % 1) - 0.5);
    const joint = g.hand > 0.5 ? 1.5 : 1;
    return { c: shade(UNDER, weave(p) * joint * (rib > 0.4 ? 0.75 : 1)), r: 0.55, m: 0.45, h: (rib > 0.4 ? -0.6 : 0) + (hx > 0.45 ? -0.4 : 0), flat: 0.35 };
  };
  const maps = await paintTextures(b.body, b.skel, J, paint, 'male');
  const inHelmet = (i) => b.body.verts[i].p.y > 1.6;
  const headless = [];
  for (let t = 0; t < b.body.idx.length; t += 3) {
    const tri = b.body.idx.slice(t, t + 3);
    if (!tri.every(inHelmet)) headless.push(...tri);
  }
  const ux = J.upperarm_l.x,
    lx = J.lowerarm_l.x,
    hx = J.hand_l.x,
    ay = J.upperarm_l.y;
  const eyeY = 1.699;
  const S = (f, off, o) => shell(b.body, b.skel, f, off, o);
  const sides = (f, off, o) => merge([1, -1].map((s) => S((p, n, g) => (p.x * s > 0 ? f(p, n, g) : -1), off, o)));
  const chestPlate = (s) =>
    S((p, n, g) => Math.min(poly2(p.x * s, p.y, [[0.006, 1.49], [0.12, 1.505], [0.19, 1.44], [0.155, 1.315], [0.04, 1.29], [0.006, 1.335]]), n.z - 0.05, g.torso - 0.3), 0.028, { maxEdge: 0.03 });
  const plate = merge([
    chestPlate(1),
    chestPlate(-1),
    // upper back + abdominal bands
    S((p, n, g) => Math.min(band(p.y, 1.24, 1.5), -n.z - 0.3, 0.16 - Math.abs(p.x)), 0.022),
    ...[1.225, 1.163, 1.101].map((y, i) => S((p, n, g) => Math.min(band(p.y, y - 0.024, y + 0.024), 0.105 - i * 0.012 - Math.abs(p.x), n.z - 0.05), 0.02)),
    // shoulders, biceps, gauntlets
    sides((p, n) => Math.min(band(Math.abs(p.x), ux - 0.06, ux + 0.085), (p.y - ay + 0.035) * 0.5), 0.042),
    sides((p) => (p.y > 1.2 ? band(Math.abs(p.x), ux + 0.115, lx - 0.05) : -1), 0.016),
    sides((p) => (p.y > 1.2 ? band(Math.abs(p.x), lx + 0.035, hx - 0.012) : -1), (p) => 0.02 + 0.016 * smooth(lx + 0.05, hx - 0.03, Math.abs(p.x))),
    sides((p, n) => Math.min(Math.abs(p.x) - hx - 0.012, hx + 0.1 - Math.abs(p.x), n.y - 0.35, p.y - 1.3), 0.008),
    // hips, thighs, shins, boots
    sides((p, n) => Math.min(band(p.y, 0.86, 1.01), Math.abs(p.x) - 0.1, n.y * 0 + 1), 0.024),
    sides((p, n, g) => Math.min(band(p.y, 0.6, 0.85 + 0.25 * (Math.abs(p.x) - 0.11)), n.z + 0.25, g.thigh - 0.3, Math.abs(p.x) - 0.035), 0.022),
    sides((p, n, g) => Math.min(band(p.y, 0.16, 0.47), g.calf - 0.25), (p) => 0.018 + 0.014 * smooth(0.45, 0.2, p.y)),
    sides((p) => 0.145 - p.y, 0.022),
    // helmet: a smooth machined shell with a separate jaw guard, plus a neck collar
    rigid(b.skel, 'Head', sph(1, 20, 16), { p: [0, 1.722, -0.006], s: [0.101, 0.118, 0.12] }),
    rigid(b.skel, 'Head', new THREE.CylinderGeometry(0.094, 0.052, 0.085, 8, 1), { p: [0, 1.648, 0.012], r: [0.12, Math.PI / 8, 0], s: [1, 1, 1.12] }),
    ...[-1, 1].map((s) => rigid(b.skel, 'Head', box(0.028, 0.07, 0.08, 0.01), { p: [s * 0.084, 1.668, 0.045], r: [0.2, s * 0.45, 0] })),
    S((p, n, g) => Math.min(band(p.y, 1.53, 1.585), g.neck + g.head + g.torso - 0.6, 0.1 - Math.abs(p.x)), 0.016),
    // back pack
    rigid(b.skel, 'spine_03', box(0.25, 0.27, 0.085, 0.03), { p: [0, 1.345, -0.19] }),
    // missile pods
    ...[-1, 1].map((s) => rigid(b.skel, 'spine_03', cyl(0.056, 0.056, 0.11, 6), { p: [s * 0.185, 1.565, -0.13], r: [-0.35, 0, -s * 0.12] })),
  ]);
  const trim = merge([
    sides((p, n) => Math.min(band(Math.abs(p.x), ux + 0.07, ux + 0.09), (p.y - ay + 0.035) * 0.5), 0.047),
    sides((p) => (p.y > 1.2 ? band(Math.abs(p.x), lx + 0.04, lx + 0.062) : -1), 0.03),
    sides((p, n, g) => Math.min(band(p.y, 0.6, 0.625), g.thigh - 0.3, n.z + 0.25), 0.027),
    sides((p, n) => Math.min(band(p.y, 0.48, 0.575), n.z - 0.45, 0.08 - Math.abs(Math.abs(p.x) - 0.114)), 0.032),
    sides((p) => band(p.y, 0.138, 0.162), 0.036),
    S((p, n, g) => Math.min(band(p.y, 1.272, 1.29), 0.16 - g.upperarm - g.lowerarm - g.hand), 0.03),
    rigid(b.skel, 'Head', box(0.02, 0.022, 0.17, 0.009), { p: [0, 1.838, -0.012], r: [0.05, 0, 0] }),
    ...[-1, 1].map((s) => rigid(b.skel, 'Head', cyl(0.033, 0.033, 0.016, 6), { p: [s * 0.1, 1.695, -0.005], r: [0, 0, Math.PI / 2] })),
    ...[-1, 1].map((s) => rigid(b.skel, 'spine_03', cyl(0.061, 0.061, 0.02, 6), { p: [s * 0.185, 1.527, -0.116], r: [-0.35, 0, -s * 0.12] })),
    rigid(b.skel, 'spine_03', box(0.02, 0.23, 0.014, 0.006), { p: [0, 1.345, -0.235] }),
  ]);
  const chestZ = 0.15;
  const dark = merge([
    rigid(b.skel, 'spine_03', cyl(0.062, 0.062, 0.03, 6), { p: [0, 1.395, chestZ], r: [Math.PI / 2, 0, 0] }),
    rigid(b.skel, 'Head', new THREE.SphereGeometry(1, 20, 4, Math.PI * 0.14, Math.PI * 0.72, Math.PI * 0.48, Math.PI * 0.16), { p: [0, 1.722, -0.006], s: [0.1025, 0.12, 0.122] }),
    ...[-1, 1].map((s) => rigid(b.skel, s > 0 ? 'hand_l' : 'hand_r', cyl(0.028, 0.033, 0.016, 10), { p: [s * (hx + 0.06), ay - 0.022, J.hand_l.z + 0.005] })),
    ...[-1, 1].map((s) => rigid(b.skel, s > 0 ? 'foot_l' : 'foot_r', cyl(0.042, 0.05, 0.03, 10), { p: [s * J.foot_l.x, 0.012, J.foot_l.z] })),
    ...[-1, 1].map((s) => rigid(b.skel, 'spine_03', cyl(0.035, 0.05, 0.1, 10), { p: [s * 0.07, 1.19, -0.19] })),
    ...[-1, 1].map((s) => rigid(b.skel, 'spine_03', cyl(0.045, 0.045, 0.012, 6), { p: [s * 0.185, 1.621, -0.15], r: [-0.35, 0, -s * 0.12] })),
  ]);
  const core = merge([
    rigid(b.skel, 'spine_03', cyl(0.038, 0.038, 0.04, 6), { p: [0, 1.395, chestZ + 0.006], r: [Math.PI / 2, 0, 0] }),
    ...[-1, 1].flatMap((s) =>
      [0, 1, 2, 3].map((i) => {
        const a = (i / 4) * TAU + 0.8;
        return rigid(b.skel, 'spine_03', cyl(0.013, 0.013, 0.014, 6), { p: [s * 0.185 + Math.cos(a) * 0.026, 1.624 + Math.sin(a) * 0.01, -0.151 - Math.sin(a) * 0.025], r: [-0.35, 0, -s * 0.12] });
      }),
    ),
  ]);
  const visor = rigid(b.skel, 'Head', new THREE.SphereGeometry(1, 24, 2, Math.PI * 0.21, Math.PI * 0.58, Math.PI * 0.53, Math.PI * 0.055), { p: [0, 1.722, -0.006], s: [0.1045, 0.122, 0.124] });
  const nozzle = merge([
    ...[-1, 1].map((s) => rigid(b.skel, s > 0 ? 'hand_l' : 'hand_r', cyl(0.022, 0.022, 0.006, 10), { p: [s * (hx + 0.06), ay - 0.031, J.hand_l.z + 0.005] })),
    ...[-1, 1].map((s) => rigid(b.skel, s > 0 ? 'foot_l' : 'foot_r', cyl(0.034, 0.034, 0.006, 10), { p: [s * J.foot_l.x, -0.004, J.foot_l.z] })),
  ]);
  const parts = [
    { name: 'body', geo: { verts: b.body.verts, idx: headless }, mat: { maps } },
    { name: 'plate', geo: plate, mat: { color: 0x748090, rough: 0.3, metal: 0.82 } },
    { name: 'trim', geo: trim, mat: { color: 0x1fc4be, rough: 0.32, metal: 0.55 } },
    { name: 'dark', geo: dark, mat: { color: 0x15181c, rough: 0.55, metal: 0.55 } },
    { name: 'core', geo: core, mat: { color: 0x9ff8ff, rough: 0.2, metal: 0, emissive: 0x6ff0ff, strength: 2.2 } },
    { name: 'visor', geo: visor, mat: { color: 0xbffcff, rough: 0.2, metal: 0, emissive: 0x5fe8ff, strength: 2.6 } },
    { name: 'nozzle', geo: nozzle, mat: { color: 0x9fe6ff, rough: 0.3, metal: 0, emissive: 0x3fb8ff, strength: 1.2 } },
  ];
  const anchors = [
    // armR of the game rig is the model's +X side (bone "_l")
    { name: 'palmR', joint: 'hand_l', p: [hx + 0.06, ay - 0.05, J.hand_l.z] },
    { name: 'palmL', joint: 'hand_r', p: [-hx - 0.06, ay - 0.05, J.hand_l.z] },
    { name: 'bootR', joint: 'foot_l', p: [J.foot_l.x, -0.015, J.foot_l.z] },
    { name: 'bootL', joint: 'foot_r', p: [-J.foot_l.x, -0.015, J.foot_l.z] },
    { name: 'backR', joint: 'spine_03', p: [0.07, 1.15, -0.19] },
    { name: 'backL', joint: 'spine_03', p: [-0.07, 1.15, -0.19] },
    { name: 'pod0', joint: 'spine_03', p: [-0.185, 1.64, -0.158] },
    { name: 'pod1', joint: 'spine_03', p: [0.185, 1.64, -0.158] },
    { name: 'chest', joint: 'spine_03', p: [0, 1.395, chestZ + 0.04] },
  ];
  await save(writeGLB('vanguard', b.skel, parts, anchors), 'vanguard.glb');
}

// ================================================================== THUG (enemy; light-weight)
async function thug() {
  const b = await loadBase('male');
  const J = jointPos(b.skel);
  const JACKET = rgb(0x22252d),
    PANTS = rgb(0x2b2d33),
    RED = rgb(0xa81a34),
    BOOT = rgb(0x121214);
  const paint = ({ p, n, g, skin }) => {
    const ax = Math.abs(p.x);
    if (p.y > 1.545 && g.head + g.neck > 0.5) {
      if (p.y > 1.722 + 0.02 * smooth(0.05, -0.02, p.z) || (p.z < -0.01 && p.y > 1.66)) return { c: BOOT, r: 0.9 }; // cropped hair
      if (p.y < 1.663 && p.z > 0.02) return { c: shade(RED, 0.55 + 0.2 * noise(p, 60)), r: 0.85 }; // half mask
      return skinPaint(skin, 0.9);
    }
    if (ax > J.hand_l.x - 0.02 && p.y > 1.2) return { c: BOOT, r: 0.6 };
    if (p.y < 0.3) return { c: BOOT, r: 0.5, flat: 0.8 };
    if (p.y < 1.0 && g.hand + g.lowerarm < 0.3) {
      return { c: shade(PANTS, 0.8 + 0.4 * noise({ x: p.x, y: p.y * 3, z: p.z }, 25)), r: 0.9, flat: 0.6 };
    }
    if (p.y < 1.045) return { c: RED, r: 0.6, m: 0.2, flat: 1 };
    // jacket with crimson shoulder stripes and zip
    let c = JACKET;
    if (g.upperarm > 0.5 && band(ax, J.upperarm_l.x + 0.09, J.upperarm_l.x + 0.15) > 0) c = RED;
    if (n.z > 0 && ax < 0.012 && p.y < 1.5) c = RED;
    if (n.z > 0 && poly2(p.x, p.y, [[0.05, 1.42], [0.11, 1.42], [0.08, 1.37]]) > 0) c = RED;
    return { c: shade(c, 0.85 + 0.3 * noise(p, 30)), r: 0.62, m: 0.1, h: noise({ x: p.x, y: p.y * 2, z: p.z }, 30) * 0.8, flat: 0.55 };
  };
  const maps = await paintTextures(b.body, b.skel, J, paint, 'male', 512);
  const parts = [{ name: 'body', geo: b.body, mat: { maps: { ...maps, emissive: null } } }];
  const doc = writeGLB('thug', b.skel, parts, []);
  await MeshoptSimplifier.ready;
  await doc.transform(weld(), simplify({ simplifier: MeshoptSimplifier, ratio: 0.3, error: 0.01 }), prune());
  console.log('thug tris', doc.getRoot().listMeshes()[0].listPrimitives()[0].getIndices().getCount() / 3);
  await save(doc, 'thug.glb');
}

// ================================================================== ANIMATIONS
const CLIPS = ['Idle_Loop', 'Walk_Loop', 'Jog_Fwd_Loop', 'Sprint_Loop', 'Jump_Start', 'Jump_Loop', 'Jump_Land', 'Punch_Jab', 'Punch_Cross', 'Melee_Hook', 'OverhandThrow', 'Spell_Simple_Shoot', 'Spell_Simple_Idle_Loop'];
async function anims(base) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene();
  const nodes = new Map();
  for (const j of base.skel) nodes.set(j.name, doc.createNode(j.name).setTranslation(j.t.toArray()).setRotation(j.q.toArray()));
  for (const j of base.skel) {
    if (nodes.has(j.parent)) nodes.get(j.parent).addChild(nodes.get(j.name));
    else scene.addChild(nodes.get(j.name));
  }
  const charPelvis = base.skel.find((j) => j.name === 'pelvis').t;
  const done = new Set();
  for (const lib of [1, 2]) {
    const src = await io.read(UAL(lib));
    const manPelvis = new V(...src.getRoot().listNodes().find((n) => n.getName() === 'pelvis').getTranslation());
    const ratio = charPelvis.z / manPelvis.z;
    for (const a of src.getRoot().listAnimations()) {
      const name = a.getName();
      if (!CLIPS.includes(name) || done.has(name)) continue;
      done.add(name);
      const out = doc.createAnimation(name);
      for (const ch of a.listChannels()) {
        const target = ch.getTargetNode().getName();
        const path = ch.getTargetPath();
        if (!nodes.has(target) || /leaf/.test(target) || target === 'root') continue;
        if (!(path === 'rotation' || (path === 'translation' && target === 'pelvis'))) continue;
        const s = ch.getSampler();
        const input = new Float32Array(s.getInput().getArray());
        let values;
        if (path === 'rotation') {
          const q = s.getOutput();
          values = new Int16Array(q.getCount() * 4);
          for (let i = 0; i < q.getCount(); i++) q.getElement(i, []).forEach((x, k) => (values[i * 4 + k] = Math.round(x * 32767)));
        } else {
          const t = s.getOutput();
          values = new Float32Array(t.getCount() * 3);
          for (let i = 0; i < t.getCount(); i++) new V(...t.getElement(i, [])).sub(manPelvis).multiplyScalar(ratio).add(charPelvis).toArray(values, i * 3);
        }
        const sampler = doc
          .createAnimationSampler()
          .setInput(doc.createAccessor().setType('SCALAR').setArray(input).setBuffer(buffer))
          .setOutput(
            doc
              .createAccessor()
              .setType(path === 'rotation' ? 'VEC4' : 'VEC3')
              .setArray(values)
              .setNormalized(path === 'rotation')
              .setBuffer(buffer),
          )
          .setInterpolation(s.getInterpolation());
        out.addSampler(sampler).addChannel(doc.createAnimationChannel().setTargetNode(nodes.get(target)).setTargetPath(path).setSampler(sampler));
      }
    }
  }
  const missing = CLIPS.filter((c) => !done.has(c));
  if (missing.length) throw new Error('missing clips ' + missing);
  await doc.transform(resample({ tolerance: 0.0002 }), dedup());
  await save(doc, 'anims.glb');
}

const only = process.argv[2];
const jobs = { paragon, volt, titan, vanguard, thug, anims: async () => anims(await loadBase('male')) };
for (const [k, f] of Object.entries(jobs)) if (!only || only === k) await f();

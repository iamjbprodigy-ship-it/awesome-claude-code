import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { makeRng } from './rng.js';

/**
 * Street / park tree: bark-textured trunk and limbs plus alpha-tested leaf-clump cards
 * (textures from public/assets/city/). One geometry each for wood and crown.
 */
export function treeGeometries(quality) {
  const rng = makeRng(2024);
  const wood = [];
  const up = new THREE.Vector3(0, 1, 0);
  const limb = (a, b, r0, r1, seg) => {
    const d = new THREE.Vector3().subVectors(b, a);
    const len = d.length();
    const g = new THREE.CylinderGeometry(r1, r0, len, seg, 1, true);
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i), uv.getY(i) * len * 0.7);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, d.normalize()));
    g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
    wood.push(g);
  };
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  limb(V(0, -0.05, 0), V(0.06, 2.6, 0.03), 0.24, 0.15, 8);
  limb(V(0.06, 2.6, 0.03), V(-0.05, 4.6, 0.02), 0.15, 0.06, 6);
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + rng() * 0.6;
    const y = 2.3 + i * 0.28;
    limb(V(0.04, y, 0.02), V(Math.cos(a) * 1.5, y + 1.2 + rng() * 0.6, Math.sin(a) * 1.5), 0.09, 0.03, 5);
  }

  const center = V(0, 4.6, 0);
  const n = quality === 'low' ? 30 : 58;
  const size = quality === 'low' ? 1.9 : 1.55;
  const cards = [];
  const dir = new THREE.Vector3(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler();
  for (let i = 0; i < n; i++) {
    // golden-spiral directions, pushed outwards so the crown reads full but ragged
    const y = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - y * y), th = i * 2.399963;
    dir.set(Math.cos(th) * r, y, Math.sin(th) * r);
    const k = i % 4 === 0 ? 0.35 : 0.7 + rng() * 0.35;
    p.set(dir.x * 2.3 * k, dir.y * 1.75 * k, dir.z * 2.3 * k).add(center);
    const s = size * (0.8 + rng() * 0.45);
    const g = new THREE.PlaneGeometry(s, s);
    e.set((rng() - 0.5) * 2.2, rng() * Math.PI * 2, (rng() - 0.5) * 2.2);
    g.applyQuaternion(q.setFromEuler(e));
    g.translate(p.x, p.y, p.z);
    // spherical normals give the whole crown one soft volume instead of 60 flat cards
    const nor = g.attributes.normal, pos = g.attributes.position;
    const col = new Float32Array(pos.count * 3);
    for (let v = 0; v < pos.count; v++) {
      dir.fromBufferAttribute(pos, v).sub(center);
      const d = Math.min(1, dir.length() / 2.6);
      dir.normalize();
      dir.y += 0.45;
      dir.normalize();
      nor.setXYZ(v, dir.x, dir.y, dir.z);
      const ao = 0.45 + 0.55 * d + Math.max(0, pos.getY(v) - center.y) * 0.1;
      col.set([ao, ao, ao], v * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    cards.push(g);
  }
  return { wood: mergeGeometries(wood, false), crown: mergeGeometries(cards, false) };
}

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { loadGLTF, loadTexture } from '../../core/Assets.js';

/**
 * Real CC0 models in public/assets/city/ (see CREDITS.md). loadCityModels() is awaited by City.build();
 * every entry may be null, in which case the caller keeps its procedural version.
 */
async function loadModel(name) {
  const gltf = await loadGLTF(`city/${name}.glb`);
  if (!gltf) return null;
  try {
    const geos = [], mats = [];
    gltf.scene.updateMatrixWorld(true);
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      geos.push(o.geometry.clone().applyMatrix4(o.matrixWorld));
      mats.push(o.material);
    });
    const geometry = geos.length === 1 ? geos[0] : mergeGeometries(geos, true);
    if (!geometry) return null;
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return { geometry, material: mats.length === 1 ? mats[0] : mats };
  } catch (e) {
    console.warn(`model ${name} unusable`, e);
    return null;
  }
}

export async function loadCityModels() {
  const names = ['hydrant', 'trashcan', 'barrier', 'lamp', 'aircon', 'bench'];
  const [models, leaves, bark] = await Promise.all([
    Promise.all(names.map(loadModel)),
    loadTexture('city/leaves.webp', { color: true, repeat: false }),
    loadTexture('city/bark.webp', { color: true }),
  ]);
  const out = { leaves, bark };
  names.forEach((n, i) => (out[n] = models[i]));
  return out;
}

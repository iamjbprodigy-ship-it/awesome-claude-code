// Shared loader for bundled asset files in public/assets/<area>/.
// Paths are relative (vite base './') so they work from the built page. Nothing loads from the network
// outside the game's own files. Every loader resolves to null on failure, so callers keep their
// procedural fallback.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';

const cache = new Map();
const gltf = new GLTFLoader();
// Embedded model textures load through <img> (TextureLoader), not fetch(blob:), which strict
// page security policies can refuse.
gltf.register((parser) => {
  parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
  return { name: 'img-textures' };
});
const tex = new THREE.TextureLoader();
const hdr = new HDRLoader();

const url = (p) => `./assets/${p}`;

function once(key, load) {
  if (!cache.has(key)) {
    cache.set(
      key,
      load().catch((err) => {
        console.warn(`asset failed: ${key}`, err?.message || err);
        return null;
      }),
    );
  }
  return cache.get(key);
}

/** Resolves to the parsed GLTF ({scene, animations}). Clone before adding it twice (SkeletonUtils for skinned). */
export const loadGLTF = (path) => once(`gltf:${path}`, () => gltf.loadAsync(url(path)));

/** `color: true` for albedo maps (sRGB); leave false for normal/roughness. */
export const loadTexture = (path, { color = false, repeat = true } = {}) =>
  once(`tex:${path}:${color}:${repeat}`, async () => {
    const t = await tex.loadAsync(url(path));
    if (color) t.colorSpace = THREE.SRGBColorSpace;
    if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
  });

export const loadHDR = (path) =>
  once(`hdr:${path}`, async () => {
    const t = await hdr.loadAsync(url(path));
    t.mapping = THREE.EquirectangularReflectionMapping;
    return t;
  });

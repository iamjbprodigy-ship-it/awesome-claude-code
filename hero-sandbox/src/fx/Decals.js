import * as THREE from 'three';
import { premulBlend, FOG_VERT_PARS, FOG_VERT, FOG_FRAG_PARS, FINAL, fogUniforms } from './glsl.js';
import { DECAL_CELL } from './textures.js';

/**
 * Pooled projected-quad decals in ONE instanced draw call (oriented to the surface normal, polygon
 * offset, procedural atlas). Molten glow cools over `glowLife`; decals fade over the last 25% of life.
 */
const TYPES = {
  scorch: { tint: [0.9, 0.85, 0.8], glow: [3.0, 0.9, 0.25], glowLife: 1.8, life: 16 },
  crack: { tint: [1, 1, 1], glow: [0, 0, 0], glowLife: 0, life: 22 },
  crater: { tint: [0.95, 0.9, 0.85], glow: [2.6, 1.0, 0.3], glowLife: 2.5, life: 28 },
  frost: { tint: [0.85, 0.95, 1.1], glow: [0.4, 0.8, 1.2], glowLife: 0.8, life: 10 },
  scuff: { tint: [1, 1, 1], glow: [0, 0, 0], glowLife: 0, life: 14 },
};
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const Z = new THREE.Vector3(0, 0, 1);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class Decals {
  constructor(game, cap, atlas) {
    this.game = game;
    this.cap = cap;
    const geo = new THREE.PlaneGeometry(1, 1);
    this.aD = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage); // cell, alpha, glow, -
    this.aT = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.aG = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    geo.setAttribute('iD', this.aD);
    geo.setAttribute('iT', this.aT);
    geo.setAttribute('iG', this.aG);
    const mat = new THREE.ShaderMaterial({
      uniforms: { ...fogUniforms(), uMap: { value: atlas.tex }, uGrid: { value: new THREE.Vector2(atlas.cx, atlas.cy) } },
      transparent: true,
      depthWrite: false,
      fog: true,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      vertexShader: /* glsl */ `
        attribute vec4 iD; attribute vec3 iT; attribute vec3 iG; uniform vec2 uGrid;
        varying vec2 vUv; varying vec4 vD; varying vec3 vT; varying vec3 vG;
        ${FOG_VERT_PARS}
        void main(){
          float col = mod(iD.x, uGrid.x), row = floor(iD.x / uGrid.x);
          vUv = (vec2(col, row) + vec2(uv.x, 1.0 - uv.y)) / uGrid;
          vD = iD; vT = iT; vG = iG;
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mvPos;
          ${FOG_VERT}
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap; varying vec2 vUv; varying vec4 vD; varying vec3 vT; varying vec3 vG;
        ${FOG_FRAG_PARS}
        void main(){
          vec4 t = texture2D(uMap, vUv);
          float a = t.a * vD.y;
          vec3 glow = vG * t.g * vD.z;
          // premultiplied: albedo blends, glow adds. Encode glow as extra colour over the alpha
          vec3 col = vT * t.r + glow / max(a, 0.05);
          float add = 0.0;
          if (a < 0.004 && dot(glow, vec3(1.0)) < 0.01) discard;
          a = max(a, 0.0001);
          ${FINAL}
        }`,
    });
    premulBlend(mat);
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    for (let i = 0; i < cap; i++) this.mesh.setMatrixAt(i, ZERO);
    game.scene.add(this.mesh);
    this.items = [];
    for (let i = 0; i < cap; i++) this.items.push({ t: 0, life: 0, glowLife: 0, glow: 0, alive: false });
    this.cursor = 0;
    this.live = 0;
  }

  add(pos, normal, type = 'scorch', size = 2, life) {
    const T = TYPES[type] ?? TYPES.scorch;
    const i = this.cursor;
    this.cursor = (i + 1) % this.cap;
    const it = this.items[i];
    it.alive = true;
    it.t = 0;
    it.life = life ?? T.life;
    it.glowLife = T.glowLife;
    it.glow = T.glowLife > 0 ? 1 : 0;
    _n.copy(normal ?? _p.set(0, 1, 0));
    if (_n.lengthSq() < 1e-6) _n.set(0, 1, 0);
    _n.normalize();
    _q.setFromUnitVectors(Z, _n);
    _q2.setFromAxisAngle(Z, Math.random() * Math.PI * 2);
    _q.multiply(_q2);
    _p.copy(pos).addScaledVector(_n, 0.03);
    const sx = type === 'scuff' ? size * 1.6 : size;
    _s.set(sx, size, 1);
    _m.compose(_p, _q, _s);
    this.mesh.setMatrixAt(i, _m);
    this.mesh.instanceMatrix.needsUpdate = true;
    const D = this.aD.array;
    D[i * 4] = DECAL_CELL[type] ?? 0;
    D[i * 4 + 1] = 0;
    D[i * 4 + 2] = it.glow;
    this.aT.array.set(T.tint, i * 3);
    this.aG.array.set(T.glow, i * 3);
    this.aT.needsUpdate = this.aG.needsUpdate = true;
    return i;
  }

  update(dt) {
    const D = this.aD.array;
    let any = false, live = 0;
    for (let i = 0; i < this.cap; i++) {
      const it = this.items[i];
      if (!it.alive) continue;
      any = true;
      it.t += dt;
      const k = it.t / it.life;
      if (k >= 1) {
        it.alive = false;
        D[i * 4 + 1] = 0;
        D[i * 4 + 2] = 0;
        this.mesh.setMatrixAt(i, ZERO);
        this.mesh.instanceMatrix.needsUpdate = true;
        continue;
      }
      live++;
      D[i * 4 + 1] = Math.min(it.t * 12, 1) * (k > 0.75 ? 1 - (k - 0.75) / 0.25 : 1);
      D[i * 4 + 2] = it.glowLife > 0 ? Math.max(0, 1 - it.t / it.glowLife) ** 1.5 : 0;
    }
    this.live = live;
    if (any) this.aD.needsUpdate = true;
  }

  dispose() {
    this.game.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

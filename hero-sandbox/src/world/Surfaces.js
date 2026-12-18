import * as THREE from 'three';
import { surfaceUniforms, rebuildFacadeTextures } from './destruction/textures.js';
import { decalAtlas } from './city/textures.js';

/**
 * Surfaces — owned by the Building Surfaces agent (Team 2).
 *   - Quality tiering of building surface maps (512 px facades on high, no normal maps on low,
 *     concrete pore normals on structure/debris on medium+).
 *   - Wet streets: reads game.weather.wet (0..1) each frame. Road + paving become PBR on medium/high
 *     (roughness + puddle mask from the city textures) and get darker, smoother and more reflective
 *     (scene.environment) as wet rises; puddles grow from the low spots. Low quality only darkens.
 *     Facades share surfaceUniforms.uWet (darker, smoother when wet).
 *   - Scorch / crater ground decals from 'damage' and 'building:collapsed': one pooled InstancedMesh
 *     (1 draw call), ring buffer capped by quality, fading out over time.
 * Contract:
 *   game.surfaces = new Surfaces(game); surfaces.init()   (after world + destruction + weather)
 *   surfaces.update(dt)                                   real-time dt, after weather.update
 *   surfaces.addDecal(x, y, z, size, variant = 0, alpha = 1)   variant 0 = scorch, 1 = crater
 *   surfaces.wet                                          wetness currently applied
 */
const CAPS = { low: 24, medium: 48, high: 96 };
const HOLD = { low: 25, medium: 45, high: 70 }; // seconds at full strength
const FADE = 20; // seconds to fade out
const SCORCH_KINDS = new Set(['fire', 'energy', 'explosive', 'electric']);

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** Wet-street shader patch for a MeshStandardMaterial whose roughnessMap packs R = puddle, G = roughness. */
function patchGround(m) {
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (shader, renderer) => {
    if (prev && prev !== THREE.Material.prototype.onBeforeCompile) prev.call(m, shader, renderer);
    shader.uniforms.uWet = surfaceUniforms.uWet;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uWet;')
      .replace(
        '#include <roughnessmap_fragment>',
        [
          '#include <roughnessmap_fragment>',
          '#ifdef USE_ROUGHNESSMAP',
          '\tfloat surfPuddle = texelRoughness.r;',
          '#else',
          '\tfloat surfPuddle = 0.0;',
          '#endif',
          '\tfloat surfEdge = 1.0 - 0.85 * uWet;',
          '\tfloat surfPool = smoothstep( surfEdge, surfEdge + 0.15, surfPuddle );',
          '\troughnessFactor = mix( roughnessFactor, roughnessFactor * 0.45, uWet );',
          '\troughnessFactor = mix( roughnessFactor, 0.04, surfPool );',
          '\tdiffuseColor.rgb *= mix( 1.0, 0.62, uWet ) * ( 1.0 - 0.3 * surfPool );',
        ].join('\n'),
      );
  };
  const prevKey = m.customProgramCacheKey?.bind(m);
  m.customProgramCacheKey = () => 'hs-ground-v1|' + (prevKey ? prevKey() : '');
}

export class Surfaces {
  constructor(game) {
    this.game = game;
    this.wet = 0;
    this._wetApplied = -1;
    this.ground = []; // { mat, base: Color, darken, pbr, env0, envWet }
    this.decals = null;
    this._tokens = 8;
    this._off = [];
  }

  init() {
    const g = this.game;
    const q = g.quality ?? 'medium';
    this.quality = q;
    const guard = (name, fn) => {
      try {
        fn();
      } catch (e) {
        console.warn('Surfaces: ' + name + ' disabled', e);
      }
    };
    guard('building maps', () => this._setupBuildings(q));
    guard('wet streets', () => this._setupGround(q));
    guard('decals', () => this._setupDecals(q));
    if (g.events) {
      this._off.push(g.events.on('damage', (info) => this._onDamage(info)));
      this._off.push(g.events.on('building:collapsed', (e) => this._onCollapse(e)));
    }
    this._applyWet(0);
  }

  // ---------------------------------------------------------------- buildings

  _setupBuildings(q) {
    const d = this.game.destruction;
    if (!d?.facadeMats) return;
    for (const m of Object.values(d.facadeMats)) {
      if (q === 'high') rebuildFacadeTextures(m, 512, true);
      else if (q === 'low' && m.normalMap) {
        m.normalMap.dispose();
        m.normalMap = null;
        m.needsUpdate = true;
      }
    }
    const nrm = d.concreteTex?.userData?.normalMap;
    if (q !== 'low' && nrm) {
      for (const m of [d.structMat, d.debris?.mat]) {
        if (!m || !m.isMeshStandardMaterial || m.normalMap) continue;
        m.normalMap = nrm;
        m.normalScale.set(0.7, 0.7);
        m.needsUpdate = true;
      }
    }
  }

  // ---------------------------------------------------------------- wet streets

  _findMeshesUsing(mat) {
    const out = [];
    const root = this.game.world?.sceneryGroup ?? this.game.scene;
    root?.traverse?.((o) => {
      if (o.isMesh && o.material === mat) out.push(o);
    });
    return out;
  }

  _setupGround(q) {
    const city = this.game.world;
    const mats = city?.materials;
    if (!mats) return;
    const pbr = q !== 'low';
    for (const kind of ['road', 'pave', 'grass']) {
      let mat = mats[kind];
      if (!mat || !mat.color) continue;
      const surf = mat.map?.userData?.surface ?? null;
      const wantPbr = pbr && kind !== 'grass';
      if (wantPbr && !mat.isMeshStandardMaterial) {
        // one-time swap Lambert -> Standard (same maps, same offsets), so wetness can reflect the sky
        const nm = new THREE.MeshStandardMaterial({
          map: mat.map,
          color: mat.color.clone().multiplyScalar(0.92), // env irradiance adds a little light vs Lambert
          vertexColors: mat.vertexColors,
          polygonOffset: mat.polygonOffset,
          polygonOffsetFactor: mat.polygonOffsetFactor,
          polygonOffsetUnits: mat.polygonOffsetUnits,
          side: mat.side,
          fog: mat.fog,
          roughness: surf ? 1 : kind === 'road' ? 0.88 : 0.82,
          metalness: 0,
          envMapIntensity: 0.35,
        });
        if (surf) nm.roughnessMap = surf;
        nm.name = mat.name || kind;
        for (const mesh of this._findMeshesUsing(mat)) mesh.material = nm;
        mat.dispose();
        mats[kind] = nm;
        mat = nm;
        patchGround(nm);
      } else if (wantPbr) {
        if (surf && !mat.roughnessMap) {
          mat.roughnessMap = surf;
          mat.roughness = 1;
        }
        patchGround(mat);
        mat.needsUpdate = true;
      }
      const isPbr = wantPbr && mat.isMeshStandardMaterial;
      this.ground.push({
        mat,
        base: mat.color.clone(),
        darken: kind === 'grass' ? 0.22 : 0.35,
        pbr: isPbr,
        env0: isPbr ? mat.envMapIntensity : 0,
        envWet: kind === 'road' ? 1.3 : 0.9,
      });
    }
  }

  _applyWet(w) {
    this._wetApplied = w;
    this.wet = w;
    surfaceUniforms.uWet.value = w;
    for (const e of this.ground) {
      if (e.pbr) e.mat.envMapIntensity = e.env0 + e.envWet * w;
      else e.mat.color.copy(e.base).multiplyScalar(1 - e.darken * w);
    }
  }

  // ---------------------------------------------------------------- decals

  _setupDecals(q) {
    const max = CAPS[q] ?? CAPS.medium;
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const fade = new Float32Array(max * 2);
    const aDecal = new THREE.InstancedBufferAttribute(fade, 2);
    aDecal.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aDecal', aDecal);
    const mat = new THREE.MeshBasicMaterial({
      map: decalAtlas(q === 'low' ? 128 : 256),
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 aDecal;\nvarying float vDecalFade;')
        .replace(
          '#include <uv_vertex>',
          ['#include <uv_vertex>', '#ifdef USE_MAP', '\tvMapUv.x = vMapUv.x * 0.5 + aDecal.y * 0.5;', '#endif', '\tvDecalFade = aDecal.x;'].join('\n'),
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vDecalFade;')
        .replace('#include <map_fragment>', '#include <map_fragment>\n\tdiffuseColor.a *= vDecalFade;');
    };
    mat.customProgramCacheKey = () => 'hs-decal-v1';
    const mesh = new THREE.InstancedMesh(geo, mat, max);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false; // instances move around the whole city; it is a single cheap draw
    mesh.renderOrder = 1;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'surface-decals';
    mesh.count = 0;
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < max; i++) mesh.setMatrixAt(i, _m);
    this.game.scene.add(mesh);
    this.decals = {
      mesh,
      aDecal,
      fade,
      max,
      hold: HOLD[q] ?? HOLD.medium,
      life: new Float32Array(max),
      alpha: new Float32Array(max),
      size: new Float32Array(max),
      variant: new Uint8Array(max),
      pos: new Float32Array(max * 3),
      next: 0,
      used: 0,
    };
  }

  /** Place a ground decal (variant 0 = scorch, 1 = crater). Merges into a similar nearby decal. */
  addDecal(x, y, z, size, variant = 0, alpha = 1) {
    const D = this.decals;
    if (!D || !(size > 0)) return -1;
    const full = D.hold + FADE;
    // merge with a live decal of the same kind and similar size nearby (beams, repeated punches)
    for (let i = 0; i < D.used; i++) {
      if (D.life[i] <= 0 || D.variant[i] !== variant) continue;
      const si = D.size[i];
      if (size > si * 2 || size < si * 0.5) continue;
      const dx = D.pos[i * 3] - x,
        dz = D.pos[i * 3 + 2] - z;
      const lim = 0.35 * Math.max(size, si);
      if (dx * dx + dz * dz > lim * lim) continue;
      D.alpha[i] = Math.min(1, D.alpha[i] + 0.25 * alpha);
      D.life[i] = full;
      if (size > si) {
        D.size[i] = size;
        this._writeMatrix(i, D.pos[i * 3], D.pos[i * 3 + 1], D.pos[i * 3 + 2], size);
      }
      this._writeFade(i);
      return i;
    }
    if (this._tokens < 1) return -1; // rate limit new decals
    this._tokens -= 1;
    const i = D.next;
    D.next = (D.next + 1) % D.max;
    if (D.used < D.max) D.used++;
    D.mesh.count = D.used;
    D.life[i] = full;
    D.alpha[i] = clamp(alpha, 0, 1);
    D.size[i] = size;
    D.variant[i] = variant;
    D.pos[i * 3] = x;
    D.pos[i * 3 + 1] = y;
    D.pos[i * 3 + 2] = z;
    D.fade[i * 2 + 1] = variant;
    this._writeMatrix(i, x, y, z, size);
    this._writeFade(i);
    return i;
  }

  _writeMatrix(i, x, y, z, size) {
    const D = this.decals;
    _q.setFromAxisAngle(_up, Math.random() * Math.PI * 2);
    _m.compose(_p.set(x, y + 0.03, z), _q, _s.set(size, 1, size));
    D.mesh.setMatrixAt(i, _m);
    D.mesh.instanceMatrix.needsUpdate = true;
  }

  _writeFade(i) {
    const D = this.decals;
    D.fade[i * 2] = D.alpha[i] * clamp(D.life[i] / FADE, 0, 1);
    D.aDecal.needsUpdate = true;
  }

  _groundAt(c, maxAbove) {
    const w = this.game.world;
    if (w?.isWater?.(c.x, c.z)) return null;
    const gy = w?.groundHeightAt?.(c.x, c.z) ?? 0;
    const above = c.y - gy;
    if (above > maxAbove || above < -2) return null;
    return { gy, above };
  }

  _onDamage(info) {
    if (!this.decals || !info?.center || info.noDecal) return;
    const kind = info.kind ?? 'blunt';
    if (kind === 'ice') return;
    const power = info.power ?? 0,
      radius = Math.max(0.5, info.radius ?? 1);
    const scorch = SCORCH_KINDS.has(kind);
    if (power < (scorch ? 250 : 1500)) return;
    const reach = radius + 0.6;
    const hit = this._groundAt(info.center, reach);
    if (!hit) return;
    const c = info.center;
    const near = 1 - 0.6 * clamp(hit.above / reach, 0, 1);
    const size = clamp(radius * 1.8, 1.4, 22) * (0.85 + Math.random() * 0.3);
    this.addDecal(c.x, hit.gy, c.z, size, scorch ? 0 : 1, near * (scorch ? 0.95 : 0.85));
    // big explosive / impact hits leave a crater inside the scorch
    if (scorch && kind === 'explosive' && power >= 8000) this.addDecal(c.x, hit.gy, c.z, size * 0.55, 1, near * 0.9);
  }

  _onCollapse(e) {
    if (!this.decals || !e?.position) return;
    const b = e.destructible,
      sz = e.building?.size;
    const foot = Math.max(b?.w ?? sz?.x ?? 20, b?.d ?? sz?.z ?? 20);
    const c = e.position;
    const w = this.game.world;
    if (w?.isWater?.(c.x, c.z)) return;
    const gy = w?.groundHeightAt?.(c.x, c.z) ?? 0;
    this._tokens = Math.max(this._tokens, 1);
    this.addDecal(c.x, gy, c.z, clamp(foot * 1.5, 10, 70), 1, 0.6);
  }

  // ---------------------------------------------------------------- frame

  update(dt) {
    dt = Math.min(dt || 0, 0.25);
    const w = clamp(this.game.weather?.wet ?? 0, 0, 1);
    if (Math.abs(w - this._wetApplied) > 0.004 || (w === 0 && this._wetApplied !== 0)) this._applyWet(w);

    this._tokens = Math.min(8, this._tokens + dt * 6);
    const D = this.decals;
    if (!D) return;
    let dirty = false;
    for (let i = 0; i < D.used; i++) {
      if (D.life[i] <= 0) continue;
      D.life[i] -= dt;
      if (D.life[i] <= 0) {
        D.life[i] = 0;
        D.fade[i * 2] = 0;
        _m.makeScale(0, 0, 0);
        D.mesh.setMatrixAt(i, _m);
        D.mesh.instanceMatrix.needsUpdate = true;
        dirty = true;
      } else if (D.life[i] < FADE) {
        D.fade[i * 2] = D.alpha[i] * (D.life[i] / FADE);
        dirty = true;
      }
    }
    if (dirty) D.aDecal.needsUpdate = true;
  }

  dispose() {
    for (const off of this._off) off?.();
    this._off.length = 0;
    if (this.decals) {
      this.decals.mesh.removeFromParent();
      this.decals.mesh.geometry.dispose();
      this.decals.mesh.material.map?.dispose();
      this.decals.mesh.material.dispose();
      this.decals = null;
    }
  }
}

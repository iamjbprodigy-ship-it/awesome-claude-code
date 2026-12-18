import * as THREE from 'three';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import { G } from '../../core/Physics.js';

/**
 * Sun/moon shadows per quality tier.
 *   high   : 3-cascade CSM (2048², blended cascades, 360 m reach). Every lit built-in material in the
 *            scene is set up for CSM automatically (scene sweep before each render; chains any existing
 *            onBeforeCompile + program cache key, so other systems' shader patches keep working).
 *            city.sun stays the canonical key-light object (colour/intensity/direction) but is hidden;
 *            the cascade lights copy it.
 *   medium : the single 1024² map glued (texel-snapped) to the hero (city.sun).
 *   low    : no shadow maps; a soft blob decal under the hero (one raycast per frame).
 */
const LITE = (m) => m && (m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshToonMaterial);

export class ShadowSystem {
  constructor(game, sky) {
    this.game = game;
    this.sky = sky;
    const q = game.quality;
    this.mode = !game.renderer.shadowMap.enabled ? 'blob' : q === 'high' ? 'csm' : q === 'medium' ? 'single' : 'blob';
    this._f = new THREE.Vector3();
    this._r = new THREE.Vector3();
    this._u = new THREE.Vector3();
    this._t = new THREE.Vector3();
    const sun = sky.sun;
    if (this.mode === 'csm') {
      try {
        this._initCSM();
      } catch (e) {
        console.warn('[shadows] CSM unavailable, falling back', e);
        this.mode = 'single';
      }
    }
    if (this.mode === 'single') {
      sun.castShadow = true;
      this.shadowHalf = 70;
      sun.shadow.mapSize.set(1024, 1024);
      const cam = sun.shadow.camera;
      cam.left = cam.bottom = -this.shadowHalf;
      cam.right = cam.top = this.shadowHalf;
      cam.near = 1;
      cam.far = 900;
      cam.updateProjectionMatrix();
      sun.shadow.bias = -0.0005;
      sun.shadow.normalBias = 0.05;
    }
    if (this.mode === 'blob') this._initBlob();
  }

  _initCSM() {
    const game = this.game, scene = game.scene;
    const csm = new CSM({
      camera: game.camera, parent: scene, cascades: 3, maxFar: 360, mode: 'practical', shadowMapSize: 2048,
      lightDirection: new THREE.Vector3(-1, -1, -1).normalize(), lightIntensity: 2.5, lightMargin: 260, shadowBias: -0.00025,
    });
    csm.fade = true;
    for (const l of csm.lights) {
      l.shadow.normalBias = 0.035;
      l.shadow.camera.far = 1200;
    }
    csm.updateFrustums();
    this.csm = csm;
    this.sky.sun.castShadow = false;
    this.sky.sun.visible = false; // invisible lights are not evaluated; CSM lights carry its colour
    this._seen = new WeakSet();
    this._aspect = game.camera.aspect;
    this._fov = game.camera.fov;
    const prev = scene.onBeforeRender;
    scene.onBeforeRender = (...args) => {
      prev?.apply(scene, args);
      this._sweep();
    };
  }

  /** Give every lit material in the scene CSM support exactly once (before it is compiled). */
  _sweep() {
    const seen = this._seen;
    this.game.scene.traverseVisible((o) => {
      if (!o.isMesh) return;
      const m = o.material;
      if (Array.isArray(m)) for (const x of m) this._setup(x, seen);
      else this._setup(m, seen);
    });
  }

  _setup(m, seen) {
    if (!m || seen.has(m)) return;
    seen.add(m);
    if (!LITE(m)) return;
    const csm = this.csm;
    const prevOBC = m.onBeforeCompile;
    const protoKey = THREE.Material.prototype.customProgramCacheKey;
    const prevKey = m.customProgramCacheKey;
    const hadOwn = prevKey !== protoKey;
    csm.setupMaterial(m);
    const csmOBC = m.onBeforeCompile;
    m.onBeforeCompile = function (shader, renderer) {
      if (prevOBC && prevOBC !== protoOBC) prevOBC.call(this, shader, renderer);
      csmOBC.call(this, shader, renderer);
    };
    m.customProgramCacheKey = function () {
      return (hadOwn ? prevKey.call(this) : (prevOBC ?? '').toString()) + '|csm';
    };
    m.addEventListener('dispose', () => csm.shaders.delete(m));
    m.needsUpdate = true;
  }

  _initBlob() {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, 'rgba(0,0,0,0.85)');
    g.addColorStop(0.5, 'rgba(0,0,0,0.45)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    const tex = new THREE.CanvasTexture(c);
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.6, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    this.blob = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), mat);
    this.blob.name = 'hero-blob-shadow';
    this.blob.renderOrder = 2;
    this.blob.visible = false;
    this.game.scene.add(this.blob);
    this._down = new THREE.Vector3(0, -1, 0);
  }

  update(focus) {
    const sky = this.sky, sun = sky.sun;
    if (this.mode === 'csm') {
      const csm = this.csm, cam = this.game.camera;
      if (cam.aspect !== this._aspect || cam.fov !== this._fov) {
        this._aspect = cam.aspect;
        this._fov = cam.fov;
        csm.updateFrustums();
      }
      csm.lightDirection.copy(sky.lightDir).negate();
      for (const l of csm.lights) {
        l.color.copy(sun.color);
        l.intensity = sun.intensity;
        l.castShadow = sun.intensity > 0.02;
      }
      csm.update();
      return;
    }
    if (this.mode === 'single') {
      const f = this._f.copy(sky.lightDir).negate();
      const r = this._r.crossVectors(f, THREE.Object3D.DEFAULT_UP);
      if (r.lengthSq() < 1e-6) r.set(1, 0, 0);
      r.normalize();
      const u = this._u.crossVectors(r, f).normalize();
      const texel = (this.shadowHalf * 2) / sun.shadow.mapSize.x;
      const tr = Math.round(focus.dot(r) / texel) * texel;
      const tu = Math.round(focus.dot(u) / texel) * texel;
      this._t.copy(r).multiplyScalar(tr).addScaledVector(u, tu).addScaledVector(f, focus.dot(f));
      sun.castShadow = sun.intensity > 0.02;
    } else this._t.copy(focus);
    sun.target.position.copy(this._t);
    sun.position.copy(this._t).addScaledVector(sky.lightDir, 400);
    sun.target.updateMatrixWorld();
    if (this.blob) this._updateBlob();
  }

  _updateBlob() {
    const hero = this.game.hero;
    const b = this.blob;
    if (!hero?.position || !this.game.physics?.raycast) { b.visible = false; return; }
    const o = this._t.copy(hero.position);
    o.y += 0.4;
    let hit = null;
    try {
      hit = this.game.physics.raycast(o, this._down, 40, G.STATIC | G.DEBRIS | G.PROP, hero.body ?? null);
    } catch { hit = null; }
    if (!hit) { b.visible = false; return; }
    const h = Math.max(0, hit.distance - 0.4);
    const k = 1 - Math.min(h / 25, 1);
    b.visible = k > 0.02;
    b.position.set(hero.position.x, hit.point.y + 0.04, hero.position.z);
    const s = (1.4 + h * 0.08) * (hero.scale ?? 1);
    b.scale.set(s, 1, s);
    b.material.opacity = 0.55 * k * (0.35 + 0.65 * Math.min(1, this.sky.sun.intensity / 1.5));
  }
}

const protoOBC = THREE.Material.prototype.onBeforeCompile;

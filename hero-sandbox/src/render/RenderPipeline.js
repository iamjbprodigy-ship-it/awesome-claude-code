import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import { Bloom } from './Bloom.js';
import { AutoExposure } from './AutoExposure.js';
import { FS_VERT, COMPOSITE_FRAG } from './shaders.js';

/**
 * Lean HDR render pipeline (Rendering agent).
 *
 *   scene -> HalfFloat sceneRT (+DepthTexture)  [linear HDR; three skips renderer tone mapping on RTs]
 *        -> [soft layer pass, if depthTexture was requested]
 *        -> auto exposure (GPU, every N frames)  -> [GTAO half-res, high only]
 *        -> mip-chain bloom (exposure-aware, saturation-aware threshold)
 *        -> composite: exposure, bloom, AO, radial/motion blur, CA, white balance, ACES|AgX tonemap,
 *           grade (contrast, lift/gamma/gain, saturation, split tone), vignette, flash, grain+dither, sRGB
 *        -> RGBA8 ldrRT -> FXAA (low) | SMAA (medium/high) -> screen
 * Tone mapping + sRGB encode happen exactly once, in the composite shader (renderer.toneMapping is
 * ignored by our post materials and never applies to render targets).
 *
 * Contract:
 *   new RenderPipeline(game); pipeline.init()      (after world is built)
 *   pipeline.render(dt)  ·  pipeline.resize(w, h)  ·  pipeline.setQuality('low'|'medium'|'high')
 *   pipeline.hitFlash(intensity, color?)            brief white/orange screen flash (0..1+)
 *   pipeline.chromaticPulse(amount)                 lens chromatic aberration pulse (0..1)
 *   pipeline.grade                                  live-tweakable look (see DEFAULT_GRADE); setGrade(partial)
 *   pipeline.resolutionScale / .dynamicResolution   dynamic resolution (scale of the quality's pixel ratio)
 *   pipeline.stats                                  { ms, fps, scale, width, height, quality, aa, ao, bloomLevels }
 *   pipeline.depthTexture                           scene depth (copy) for soft particles; see SOFT_LAYER
 *   pipeline.SOFT_LAYER (=3)                        objects ONLY on this layer render after the depth copy,
 *                                                   so their shaders may sample pipeline.depthTexture
 *   pipeline.enabled = false                        bypass (plain renderer.render) for A/B or fallback
 *   pipeline.warmup()                               compile scene shaders now (also auto on hero:spawned)
 */

export const DEFAULT_GRADE = {
  toneMapper: 'aces', // 'aces' | 'agx'
  exposure: 0, // EV bias on top of auto exposure
  autoExposure: true,
  exposureKey: 0.2, // target average scene luminance (after exposure)
  minEV: -2.5,
  maxEV: 2.0,
  manualEV: 0.7, // used when autoExposure=false
  adaptSpeedUp: 1.1, // getting brighter (entering shade) — slower
  adaptSpeedDown: 2.4, // getting darker (into bright light) — faster
  bloomStrength: 0.55,
  bloomThreshold: 1.05,
  bloomKnee: 0.55,
  bloomGrey: 0.42, // how much grey/white surfaces count toward the threshold (1 = plain max-channel)
  saturation: 1.12,
  contrast: 1.07,
  temperature: 0.06, // -1 cool .. +1 warm
  tint: 0, // -1 magenta .. +1 green
  lift: [0.0, 0.004, 0.014],
  gamma: [1.0, 1.0, 1.0],
  gain: [1.02, 1.0, 0.975],
  shadowTint: [-0.014, 0.0, 0.022], // cool shadows
  highlightTint: [0.022, 0.008, -0.016], // warm highlights
  vignette: 0.3,
  grain: null, // null = tier default
  chromaticAberration: 0, // base CA (pulses add on top)
  aoStrength: 0.85,
};

const TIERS = {
  low: { bloomLevels: 5, aa: 'fxaa', ao: false, blurSamples: 4, motionBlur: false, grain: 0, aeEvery: 4, prCap: 1 },
  medium: { bloomLevels: 6, aa: 'smaa', ao: false, blurSamples: 6, motionBlur: true, grain: 0.028, aeEvery: 2, prCap: 1.5 },
  high: { bloomLevels: 7, aa: 'smaa', ao: true, blurSamples: 8, motionBlur: true, grain: 0.034, aeEvery: 2, prCap: 2 },
};

const SOFT_LAYER = 3;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _white = new THREE.Color(1, 1, 1);
const _orange = new THREE.Color(1.0, 0.55, 0.2);

export class RenderPipeline {
  constructor(game) {
    this.game = game;
    this.SOFT_LAYER = SOFT_LAYER;
    this.enabled = true;
    this.failed = false;
    this.grade = structuredClone(DEFAULT_GRADE);
    this.dynamicResolution = true;
    this.autoImpactFx = true; // big 'damage' events near the camera pulse CA automatically
    this.stats = { ms: 16.7, fps: 60, scale: 1, width: 0, height: 0, quality: game.quality, aa: '', ao: false, bloomLevels: 0 };
    this._scale = 1;
    this._ca = 0;
    this._flash = 0;
    this._flashColor = new THREE.Color(1, 1, 1);
    this._time = 0;
    this._aeAcc = 0;
    this._frame = 0;
    this._lastNow = 0;
    this._ftAvg = 16.7;
    this._lastScaleChange = 0;
    this._lastUpscale = -100;
    this._upBlockUntil = 0;
    this._wantDepth = false;
    this._prevCamPos = new THREE.Vector3();
    this._camVel = new THREE.Vector3();
    this._blurCenter = new THREE.Vector2(0.5, 0.5);
  }

  init() {
    const r = this.game.renderer;
    const gl = r.getContext();
    const isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const halfOK = r.extensions.has('EXT_color_buffer_half_float') || r.extensions.has('EXT_color_buffer_float');
    if (!isWebGL2 || !halfOK) {
      this.failed = true; // plain forward rendering with the renderer's own ACES
      console.warn('[RenderPipeline] HDR targets unsupported; using direct rendering');
      return;
    }
    r.info.autoReset = false;
    this.sceneRT = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
      depthBuffer: true, depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    });
    this.ldrRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false });
    this.ae = new AutoExposure();
    this.bloom = new Bloom(5);
    this.composite = new THREE.ShaderMaterial({
      vertexShader: FS_VERT, fragmentShader: COMPOSITE_FRAG, depthTest: false, depthWrite: false, toneMapped: false,
      defines: { BLUR_SAMPLES: 4, TONEMAP: 0 },
      uniforms: {
        tScene: { value: this.sceneRT.texture }, tBloom: { value: null }, tAdapt: { value: null }, tAO: { value: null },
        uAOStrength: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) }, uEVBias: { value: 0 }, uBloomStrength: { value: 0.5 },
        uWB: { value: new THREE.Vector3(1, 1, 1) }, uContrast: { value: 1 }, uSat: { value: 1 },
        uLift: { value: new THREE.Vector3() }, uGamma: { value: new THREE.Vector3(1, 1, 1) }, uGain: { value: new THREE.Vector3(1, 1, 1) },
        uShadowTint: { value: new THREE.Vector3() }, uHighTint: { value: new THREE.Vector3() },
        uVignette: { value: 0 }, uGrain: { value: 0 }, uTime: { value: 0 }, uCA: { value: 0 }, uBlur: { value: 0 },
        uBlurCenter: { value: new THREE.Vector2(0.5, 0.5) }, uFlash: { value: new THREE.Vector4() },
      },
    });
    this.fxaa = new THREE.ShaderMaterial({
      vertexShader: FXAAShader.vertexShader, fragmentShader: FXAAShader.fragmentShader,
      uniforms: THREE.UniformsUtils.clone(FXAAShader.uniforms), depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.quad = new FullScreenQuad(this.composite);

    this.basePR = r.getPixelRatio();
    this.setQuality(this.game.quality);
    this.game.events?.on?.('hero:spawned', () => { this._warmPending = true; });
    this.game.events?.on?.('damage', (e) => this._onDamage(e));
    this.game.camera.getWorldPosition(this._prevCamPos);

    // Shader warm-up: scene materials (compiled for render-target output) + every post pass via one frame.
    try {
      this.warmup();
      this._render(1 / 60);
    } catch (e) {
      this._fail(e);
    }
  }

  // ------------------------------------------------------------------------------------------
  // public API
  // ------------------------------------------------------------------------------------------

  setGrade(partial) { Object.assign(this.grade, partial); return this.grade; }

  hitFlash(intensity = 1, color) {
    const i = THREE.MathUtils.clamp(intensity, 0, 1.5);
    if (i <= this._flash) return;
    this._flash = i;
    if (color !== undefined) this._flashColor.set(color);
    else this._flashColor.copy(_white).lerp(_orange, THREE.MathUtils.clamp(i, 0, 1) * 0.7);
  }

  chromaticPulse(amount = 1) { this._ca = Math.max(this._ca, THREE.MathUtils.clamp(amount, 0, 1.5)); }

  get resolutionScale() { return this._scale; }
  set resolutionScale(s) { this._applyScale(s); }

  /** Depth of the opaque+transparent scene (copied before the SOFT_LAYER pass). Requesting it enables the copy. */
  get depthTexture() {
    if (!this.depthRT) return null;
    this._wantDepth = true;
    return this.depthRT.depthTexture;
  }

  warmup() {
    const r = this.game.renderer;
    if (!this.sceneRT) { r.compile(this.game.scene, this.game.camera); return; }
    const prev = r.getRenderTarget();
    r.setRenderTarget(this.sceneRT);
    r.compile(this.game.scene, this.game.camera);
    r.setRenderTarget(prev);
  }

  setQuality(q) {
    if (!TIERS[q]) q = 'medium';
    this.quality = q;
    this.tier = TIERS[q];
    if (!this.sceneRT) return;
    const t = this.tier;
    this.basePR = Math.min(window.devicePixelRatio || 1, t.prCap);
    if (this.bloom.levels !== t.bloomLevels) this.bloom.setLevels(t.bloomLevels);
    this.composite.defines.BLUR_SAMPLES = t.blurSamples;
    this.composite.needsUpdate = true;
    // AA
    this.aa = t.aa;
    if (this.aa === 'smaa' && !this.smaa && !this._smaaBroken) {
      this.smaa = new SMAAPass();
      this.smaa.renderToScreen = true;
      const img = this.smaa._areaTexture?.image;
      if (img) img.addEventListener?.('error', () => { this._smaaBroken = true; });
    }
    if (this._smaaBroken) this.aa = 'fxaa';
    // AO
    if (t.ao && !this.gtao) {
      this.gtao = new GTAOPass(this.game.scene, this.game.camera, 2, 2, { depthTexture: this.sceneRT.depthTexture });
      this.gtao.output = GTAOPass.OUTPUT.Off;
      this.gtao.updateGtaoMaterial({ radius: 1.6, distanceExponent: 1.5, thickness: 2, scale: 1.1, samples: 8, distanceFallOff: 1, screenSpaceRadius: false });
      this.gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, rings: 2, samples: 8 });
    }
    this._aoOn = !!(t.ao && this.gtao);
    if (this.composite.defines.USE_AO !== undefined !== this._aoOn) {
      if (this._aoOn) this.composite.defines.USE_AO = ''; else delete this.composite.defines.USE_AO;
      this.composite.needsUpdate = true;
    }
    this._applyScale(this._scale, true);
  }

  resize() { this._resizeTargets(); }

  render(dt) {
    if (!this.enabled || this.failed) {
      this.game.renderer.info.reset();
      this.game.renderer.render(this.game.scene, this.game.camera);
      this._measure(dt, false);
      return;
    }
    try {
      this._render(dt);
    } catch (e) {
      this._fail(e);
      this.game.renderer.render(this.game.scene, this.game.camera);
    }
  }

  dispose() {
    for (const o of [this.sceneRT, this.ldrRT, this._depthRT, this.ae, this.bloom, this.composite, this.fxaa, this.quad, this.smaa, this.gtao]) o?.dispose?.();
  }

  // ------------------------------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------------------------------

  _fail(e) {
    if (this.failed) return;
    this.failed = true;
    console.warn('[RenderPipeline] disabled after error:', e);
    const r = this.game.renderer;
    r.info.autoReset = true;
    r.autoClear = true;
    r.setRenderTarget(null);
  }

  _onDamage(e) {
    if (!this.autoImpactFx || !e?.center || (e.power ?? 0) < 6000) return;
    const d = this.game.camera.position.distanceTo(e.center);
    const reach = 25 + Math.sqrt(e.power) * 0.5;
    if (d > reach) return;
    const k = Math.min(1, e.power / 40000) * (1 - d / reach);
    this.chromaticPulse(0.25 + 0.6 * k);
    if (e.power >= 20000) this.hitFlash(0.15 + 0.35 * k);
  }

  _minScale() {
    const h = window.innerHeight * this.basePR;
    return THREE.MathUtils.clamp(270 / Math.max(h, 1), 0.5, 1);
  }

  _applyScale(s, force = false) {
    s = THREE.MathUtils.clamp(Math.round(s * 20) / 20, this._minScale(), 1);
    if (!force && s === this._scale) return;
    this._scale = s;
    const r = this.game.renderer;
    r.setPixelRatio(this.basePR * s);
    r.setSize(window.innerWidth, window.innerHeight, false);
    this._resizeTargets();
  }

  _resizeTargets() {
    if (!this.sceneRT) return;
    const r = this.game.renderer;
    const size = r.getDrawingBufferSize(_v2d);
    const w = Math.max(1, size.x), h = Math.max(1, size.y);
    if (w === this.stats.width && h === this.stats.height) return;
    this.sceneRT.setSize(w, h);
    this.ldrRT.setSize(w, h);
    this._depthRT?.setSize(w, h);
    this.bloom.setSize(w, h);
    this.smaa?.setSize(w, h);
    this.gtao?.setSize(Math.max(1, w >> 1), Math.max(1, h >> 1));
    this.fxaa.uniforms.resolution.value.set(1 / w, 1 / h);
    this.composite.uniforms.uRes.value.set(w, h);
    this.stats.width = w; this.stats.height = h;
  }

  _measure(dt, adapt) {
    const now = performance.now();
    const ft = this._lastNow ? now - this._lastNow : dt * 1000;
    this._lastNow = now;
    if (ft > 0 && ft < 250) this._ftAvg += (ft - this._ftAvg) * 0.08;
    const s = this.stats;
    s.ms = +this._ftAvg.toFixed(2);
    s.fps = Math.round(1000 / this._ftAvg);
    s.scale = this._scale;
    s.quality = this.quality;
    s.aa = this.aa; s.ao = !!this._aoOn; s.bloomLevels = this.bloom?.levels ?? 0;
    if (adapt) this._dynres();
  }

  /** Hold ~55-60 fps: drop fast when slow, climb slowly when there is headroom; back off if climbing failed. */
  _dynres() {
    if (!this.dynamicResolution || this._frame < 30) return;
    const t = this._time;
    const ft = this._ftAvg;
    if (ft > 20.5 && t - this._lastScaleChange > 0.75 && this._scale > this._minScale()) {
      if (t - this._lastUpscale < 4) this._upBlockUntil = t + 20; // that step up was too much: stay down longer
      this._lastScaleChange = t;
      this._applyScale(this._scale - (ft > 28 ? 0.15 : 0.08));
    } else if (ft < 17.4 && t - this._lastScaleChange > 3 && t > this._upBlockUntil && this._scale < 1) {
      this._lastScaleChange = t;
      this._lastUpscale = t;
      this._applyScale(this._scale + 0.05);
    }
  }

  _updateFeel(dt) {
    const g = this.grade, u = this.composite.uniforms, cam = this.game.camera;
    this._ca *= Math.exp(-dt * 5.5);
    this._flash *= Math.exp(-dt * 11);
    if (this._ca < 0.002) this._ca = 0;
    if (this._flash < 0.004) this._flash = 0;

    // camera velocity -> motion-blur-lite focus of expansion; fovKick -> radial speed blur
    cam.getWorldPosition(_v);
    if (dt > 0) {
      _v2.copy(_v).sub(this._prevCamPos).divideScalar(dt);
      if (_v2.lengthSq() < 600 * 600) this._camVel.lerp(_v2, 1 - Math.exp(-dt * 10));
    }
    this._prevCamPos.copy(_v);
    const speed = this._camVel.length();
    let blur = 0;
    const cx = 0.5, cy = 0.5;
    let bx = cx, by = cy;
    const kick = this.game.cameraRig?.fovKick ?? 0;
    const fovBlur = THREE.MathUtils.smoothstep(kick, 3, 18) * 0.05;
    if (this.tier.motionBlur && speed > 30) {
      cam.getWorldDirection(_fwd);
      const fwdness = _v2.copy(this._camVel).normalize().dot(_fwd);
      if (fwdness > 0.25) {
        _v2.multiplyScalar(50).add(_v).project(cam);
        bx = THREE.MathUtils.clamp(_v2.x * 0.5 + 0.5, 0.15, 0.85);
        by = THREE.MathUtils.clamp(_v2.y * 0.5 + 0.5, 0.15, 0.85);
        blur = THREE.MathUtils.smoothstep(speed, 35, 160) * 0.045 * fwdness;
      }
    }
    if (fovBlur > blur) { const k = blur / fovBlur; bx = cx + (bx - cx) * k; by = cy + (by - cy) * k; blur = fovBlur; }
    this._blurCenter.lerp(_v2d.set(bx, by), 1 - Math.exp(-dt * 8));
    u.uBlur.value = blur;
    u.uBlurCenter.value.copy(this._blurCenter);

    u.uCA.value = (g.chromaticAberration ?? 0) * 0.01 + this._ca * 0.018;
    const fa = Math.min(1, this._flash) * 0.6;
    u.uFlash.value.set(this._flashColor.r, this._flashColor.g, this._flashColor.b, fa);

    // grade -> uniforms (cheap; lets time-of-day tweak `grade` live)
    u.uEVBias.value = g.exposure;
    u.uBloomStrength.value = g.bloomStrength * (1 + this._flash * 1.5);
    const tmp = THREE.MathUtils.clamp(g.temperature, -1, 1), tint = THREE.MathUtils.clamp(g.tint ?? 0, -1, 1);
    const wb = u.uWB.value.set(1 + 0.12 * tmp, 1 + 0.06 * tint, 1 - 0.12 * tmp);
    wb.divideScalar(wb.x * 0.2126 + wb.y * 0.7152 + wb.z * 0.0722);
    u.uContrast.value = g.contrast;
    u.uSat.value = g.saturation;
    u.uLift.value.fromArray(g.lift);
    u.uGamma.value.fromArray(g.gamma);
    u.uGain.value.fromArray(g.gain);
    u.uShadowTint.value.fromArray(g.shadowTint);
    u.uHighTint.value.fromArray(g.highlightTint);
    u.uVignette.value = g.vignette;
    u.uGrain.value = g.grain ?? this.tier.grain;
    u.uTime.value = this._time;
    const tm = g.toneMapper === 'agx' ? 1 : 0;
    if (this.composite.defines.TONEMAP !== tm) { this.composite.defines.TONEMAP = tm; this.composite.needsUpdate = true; }
    if (this._aoOn) u.uAOStrength.value = g.aoStrength;

    const bp = this.bloom.prefilter.uniforms;
    bp.uThreshold.value = g.bloomThreshold; bp.uKnee.value = g.bloomKnee; bp.uGrey.value = g.bloomGrey; bp.uEVBias.value = g.exposure;
  }

  _render(dt) {
    const game = this.game, r = game.renderer, scene = game.scene, cam = game.camera;
    this._time += dt;
    this._frame++;
    r.info.reset();
    this._resizeTargets();
    if (this._warmPending) { this._warmPending = false; this.warmup(); }
    this._updateFeel(dt);

    const autoClear = r.autoClear;
    r.autoClear = false;

    // 1. scene -> HDR
    r.setRenderTarget(this.sceneRT);
    r.clear(true, true, true);
    const soft = this._wantDepth;
    if (soft) cam.layers.disable(SOFT_LAYER);
    r.render(scene, cam);
    if (soft) this._renderSoftLayer(r, scene, cam);

    // 2. eye adaptation (GPU only)
    this._aeAcc += dt;
    if (this._frame % this.tier.aeEvery === 0 || this.ae.reset) {
      const g = this.grade;
      this.ae.update(r, this.sceneRT.texture, this._aeAcc, {
        key: g.exposureKey, minEV: g.minEV, maxEV: g.maxEV, speedUp: g.adaptSpeedUp, speedDown: g.adaptSpeedDown,
        manualEV: g.autoExposure ? null : g.manualEV,
      });
      this._aeAcc = 0;
    }

    // 3. AO (high)
    if (this._aoOn) {
      this.gtao.render(r, null, this.sceneRT);
      this.composite.uniforms.tAO.value = this.gtao.gtaoMap;
    }

    // 4. bloom
    this.bloom.render(r, this.sceneRT.texture, this.sceneRT.width, this.sceneRT.height, this.ae.texture);

    // 5. composite -> LDR
    const u = this.composite.uniforms;
    u.tBloom.value = this.bloom.texture;
    u.tAdapt.value = this.ae.texture;
    this.quad.material = this.composite;
    r.setRenderTarget(this.ldrRT);
    this.quad.render(r);

    // 6. AA -> screen
    if (this.aa === 'smaa' && this.smaa && !this._smaaBroken) {
      this.smaa.render(r, null, this.ldrRT);
    } else {
      this.fxaa.uniforms.tDiffuse.value = this.ldrRT.texture;
      this.quad.material = this.fxaa;
      r.setRenderTarget(null);
      this.quad.render(r);
    }

    r.autoClear = autoClear;
    this._measure(dt, true);
  }

  /** Copy depth, then draw SOFT_LAYER-only objects over the HDR target (they may sample depthTexture). */
  _renderSoftLayer(r, scene, cam) {
    r.initRenderTarget(this.depthRT);
    r.copyTextureToTexture(this.sceneRT.depthTexture, this.depthRT.depthTexture);
    const mask = cam.layers.mask;
    const bg = scene.background;
    const shadowAuto = r.shadowMap.autoUpdate;
    cam.layers.set(SOFT_LAYER);
    scene.background = null;
    r.shadowMap.autoUpdate = false;
    r.setRenderTarget(this.sceneRT);
    r.render(scene, cam);
    r.shadowMap.autoUpdate = shadowAuto;
    scene.background = bg;
    cam.layers.mask = mask;
  }
}

const _v2d = new THREE.Vector2();

// Lazily created depth copy target (the attached sceneRT depth can't be sampled while it's bound).
Object.defineProperty(RenderPipeline.prototype, 'depthRT', {
  get() {
    if (!this.sceneRT) return null;
    if (!this._depthRT) {
      this._depthRT = new THREE.WebGLRenderTarget(this.sceneRT.width, this.sceneRT.height, {
        type: THREE.UnsignedByteType, format: THREE.RedFormat, depthBuffer: true, generateMipmaps: false,
        depthTexture: new THREE.DepthTexture(this.sceneRT.width, this.sceneRT.height, THREE.UnsignedIntType),
      });
      this._depthRT.depthTexture.minFilter = this._depthRT.depthTexture.magFilter = THREE.NearestFilter;
      this.game.renderer.initRenderTarget(this._depthRT);
    }
    return this._depthRT;
  },
});

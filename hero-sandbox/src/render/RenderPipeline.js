import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { FXAAPass } from 'three/examples/jsm/postprocessing/FXAAPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

/**
 * Filmic render pipeline.
 * Contract:
 *   new RenderPipeline(game); pipeline.init()   (after world is built)
 *   pipeline.render(dt)                           replaces renderer.render(scene, camera)
 *   pipeline.resize(w, h)
 *   pipeline.setQuality('low'|'medium'|'high')
 *   pipeline.hitFlash(intensity, color?)          color: 'white' (default) | 'red' | hex | THREE.Color
 *   pipeline.chromaticPulse(amount)               0..1, decays on its own
 *
 * low    : no composer, plain renderer.render with ACES at the same exposure.
 * medium : HDR (half float) -> bloom -> ACES output -> FXAA -> grade (vignette, grain, CA, flash).
 * high   : HDR -> half-res GTAO -> sun shafts -> bloom -> ACES output -> SMAA -> grade.
 * HDR effects (AO, shafts, bloom) run before tone mapping; display-space effects (AA, grade,
 * grain) after it. Any init/render failure falls back to renderer.render.
 * Dynamic resolution scales the composer pixel ratio (the renderer pixel ratio on low).
 * Automatic game feel: 'damage' / 'building:collapsed' -> chromatic pulse, 'hero:damaged' -> red flash.
 */

const LUMA = /* glsl */ 'vec3(0.2126, 0.7152, 0.0722)';

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

/** Display-space grade: CA, lift/gamma/gain, saturation, split tone, vignette, hit flash, grain. */
const GradeShader = {
  name: 'HeroGradeShader',
  uniforms: {
    tDiffuse: { value: null },
    uLift: { value: new THREE.Vector3() },
    uGammaExp: { value: new THREE.Vector3(1, 1, 1) },
    uGain: { value: new THREE.Vector3(1, 1, 1) },
    uSat: { value: 1 },
    uShadowTint: { value: new THREE.Vector3() },
    uHighTint: { value: new THREE.Vector3() },
    uVignette: { value: 0.3 },
    uGrain: { value: 0 },
    uSeed: { value: 0 },
    uCA: { value: 0 },
    uFlashColor: { value: new THREE.Vector3(1, 1, 1) },
    uFlash: { value: 0 },
    uFlashEdge: { value: 0 },
  },
  vertexShader: FS_VERT,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec3 uLift;
uniform vec3 uGammaExp;
uniform vec3 uGain;
uniform float uSat;
uniform vec3 uShadowTint;
uniform vec3 uHighTint;
uniform float uVignette;
uniform float uGrain;
uniform float uSeed;
uniform float uCA;
uniform vec3 uFlashColor;
uniform float uFlash;
uniform float uFlashEdge;
varying vec2 vUv;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 d = vUv - 0.5;
  vec3 col;
  if (uCA > 0.0001) {
    vec2 off = d * uCA;
    col.r = texture2D(tDiffuse, vUv + off).r;
    col.g = texture2D(tDiffuse, vUv).g;
    col.b = texture2D(tDiffuse, vUv - off).b;
  } else {
    col = texture2D(tDiffuse, vUv).rgb;
  }
  col = clamp(col, 0.0, 1.0);

  // lift / gamma / gain (display space)
  col = uGain * (col + uLift * (1.0 - col));
  col = pow(max(col, vec3(0.0)), uGammaExp);

  float luma = dot(col, ${LUMA});
  col = mix(vec3(luma), col, uSat);
  // split tone: cool shadows / warm highlights (blended day -> night on the CPU)
  col += mix(uShadowTint, uHighTint, smoothstep(0.1, 0.8, luma));

  // vignette (r = 1 at the corners)
  float r = length(d) * 1.41421;
  float edge = smoothstep(0.35, 1.05, r);
  col *= 1.0 - uVignette * edge;

  // hit flash: white = whole frame, red = mostly at the edges
  float fw = clamp(uFlash * mix(1.0, edge * 1.6, uFlashEdge), 0.0, 1.0);
  col = mix(col, uFlashColor, fw);

  // film grain, strongest in the mids
  if (uGrain > 0.0) {
    float n = hash12(gl_FragCoord.xy + vec2(uSeed * 37.0, uSeed * 17.0)) - 0.5;
    col += n * uGrain * (0.6 + 0.4 * (1.0 - abs(luma * 2.0 - 1.0)));
  }
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`,
};

/** Cheap screen-space god rays toward the sun, sourced only from bright pixels near the sun. */
const ShaftsShader = {
  name: 'HeroSunShaftsShader',
  defines: { SAMPLES: 28 },
  uniforms: {
    tDiffuse: { value: null },
    uSun: { value: new THREE.Vector2(0.5, 0.5) },
    uStrength: { value: 0 },
    uAspect: { value: 1 },
    uThreshold: { value: 0.9 },
    uTint: { value: new THREE.Vector3(1, 0.95, 0.85) },
  },
  vertexShader: FS_VERT,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec2 uSun;
uniform float uStrength;
uniform float uAspect;
uniform float uThreshold;
uniform vec3 uTint;
varying vec2 vUv;

void main() {
  vec4 base = texture2D(tDiffuse, vUv);
  vec2 toSun = uSun - vUv;
  vec2 asp = vec2(uAspect, 1.0);
  float distP = length(toSun * asp);
  if (uStrength <= 0.0 || distP > 1.3) {
    gl_FragColor = base;
    return;
  }
  vec2 stepUv = toSun / float(SAMPLES);
  vec2 uv = vUv;
  vec3 acc = vec3(0.0);
  float w = 1.0;
  for (int i = 0; i < SAMPLES; i++) {
    uv += stepUv;
    vec3 s = min(texture2D(tDiffuse, uv).rgb, vec3(8.0));
    float l = dot(s, ${LUMA});
    float src = 1.0 - smoothstep(0.0, 0.3, length((uv - uSun) * asp));
    acc += s * (smoothstep(uThreshold, uThreshold + 1.0, l) * src * w);
    w *= 0.965;
  }
  acc *= uStrength / float(SAMPLES);
  acc *= 1.0 - smoothstep(0.15, 1.3, distP);
  gl_FragColor = vec4(base.rgb + acc * uTint, base.a);
}`,
};

// grade presets (display space)
const DAY_SHADOW = new THREE.Vector3(-0.006, 0.0, 0.012);
const DAY_HIGH = new THREE.Vector3(0.012, 0.005, -0.01);
const NIGHT_SHADOW = new THREE.Vector3(-0.008, 0.002, 0.022);
const NIGHT_HIGH = new THREE.Vector3(0.016, 0.007, -0.012);
const RED = new THREE.Color(1.0, 0.08, 0.04);
const WHITE = new THREE.Color(1, 1, 1);

const EXPOSURE = 1.12;
const LOW_SUN_EXPOSURE = 0.55;
const SCALE_STEPS = [1, 0.85, 0.72, 0.6];

export class RenderPipeline {
  constructor(game) {
    this.game = game;
    this.quality = 'medium';
    this.composer = null;
    this.failed = false;
    this.initError = null;
    this.passes = {};
    this.ca = 0;
    this.flash = 0;
    this.flashEdge = 0;
    this.flashColor = new THREE.Color(1, 1, 1);
    this._seed = 0;
    this._unsub = [];
    // dynamic resolution
    this.dynamicResolution = true;
    this.basePixelRatio = 1;
    this.scaleIndex = 0;
    this.frameMs = 16.7;
    this._lastNow = 0;
    this._cooldown = 2;
    this._steadyT = 0;
    this._raiseWait = 3;
    this._justRaised = false;
    // scratch
    this._v = new THREE.Vector3();
    this._fwd = new THREE.Vector3();
    this._size = new THREE.Vector2();
  }

  init() {
    const g = this.game;
    const r = g.renderer;
    this.basePixelRatio = r.getPixelRatio();
    // count draw calls over every pass of a frame (reset once per frame in render())
    r.info.autoReset = false;

    const ev = g.events;
    if (ev?.on) {
      this._unsub.push(ev.on('damage', (d) => this._onDamage(d)));
      this._unsub.push(ev.on('building:collapsed', (d) => this._onCollapse(d)));
      this._unsub.push(ev.on('hero:damaged', (d) => this._onHeroDamaged(d)));
    }
    this.setQuality(g.quality);
  }

  /** Created on first use so the low path never allocates post-processing objects. */
  _ensureComposer() {
    if (this.composer || this._composerTried) return this.composer;
    this._composerTried = true;
    const g = this.game;
    const r = g.renderer;
    try {
      const ext = r.extensions;
      const floatOK = !ext?.has || ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float');
      if (!floatOK) throw new Error('no float render targets');
      const size = r.getSize(this._size);
      const rt = new THREE.WebGLRenderTarget(size.x * this.basePixelRatio, size.y * this.basePixelRatio, { type: THREE.HalfFloatType });
      rt.texture.name = 'HeroPipeline.rt';
      this.composer = new EffectComposer(r, rt);
      const P = this.passes;
      P.render = new RenderPass(g.scene, g.camera);
      P.bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.55, 0.45, 1.1);
      P.bloom.highPassUniforms.smoothWidth.value = 0.5;
      P.output = new OutputPass();
      P.fxaa = new FXAAPass();
      P.grade = new ShaderPass(GradeShader);
    } catch (e) {
      console.warn('[RenderPipeline] post-processing unavailable, using plain render:', e?.message ?? e);
      this.composer = null;
      this.initError = e;
    }

    return this.composer;
  }

  // ---------------------------------------------------------------------------

  setQuality(q) {
    q = q === 'low' || q === 'high' ? q : 'medium';
    this.quality = q;
    const r = this.game.renderer;
    // restore the renderer pixel ratio (the low path may have scaled it)
    if (r.getPixelRatio() !== this.basePixelRatio) r.setPixelRatio(this.basePixelRatio);
    this.scaleIndex = 0;
    this._cooldown = 2;

    if (q === 'low' || this.failed || !this._ensureComposer()) {
      this._usePlain();
      return;
    }
    try {
      this._buildPasses(q);
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = EXPOSURE;
      this.composer.setPixelRatio(this.basePixelRatio);
    } catch (e) {
      this._fail(e);
    }
  }

  _usePlain() {
    const r = this.game.renderer;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = EXPOSURE;
  }

  _buildPasses(q) {
    const P = this.passes;
    const c = this.composer;
    if (q === 'high') {
      if (!P.gtao) P.gtao = this._makeGTAO();
      if (!P.shafts) P.shafts = new ShaderPass(ShaftsShader);
      if (!P.smaa) P.smaa = new SMAAPass();
    }
    c.passes.length = 0;
    const list = q === 'high'
      ? [P.render, P.gtao, P.shafts, P.bloom, P.output, P.smaa, P.grade]
      : [P.render, P.bloom, P.output, P.fxaa, P.grade];
    for (const p of list) c.addPass(p);
    P.bloom.strength = q === 'high' ? 0.42 : 0.35;
    P.bloom.radius = q === 'high' ? 0.5 : 0.4;
    const U = P.grade.uniforms;
    U.uGrain.value = q === 'high' ? 0.022 : 0.015;
    U.uVignette.value = q === 'high' ? 0.24 : 0.2;
  }

  _makeGTAO() {
    const g = this.game;
    const size = g.renderer.getSize(this._size);
    const gtao = new GTAOPass(g.scene, g.camera, size.x, size.y);
    gtao.updateGtaoMaterial({ radius: 1.6, distanceExponent: 1.5, thickness: 1.5, distanceFallOff: 1, scale: 1, samples: 12, screenSpaceRadius: false });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, rings: 2, samples: 12 });
    gtao.blendIntensity = 0.62;
    // AO at half resolution: the blend samples the AO texture by uv, so the main image stays full res
    const baseSetSize = GTAOPass.prototype.setSize;
    gtao.setSize = function (w, h) { baseSetSize.call(this, Math.max(1, Math.round(w * 0.5)), Math.max(1, Math.round(h * 0.5))); };
    // keep the far-plane sky dome, sprites and see-through effects out of the normal/depth prepass
    const dome = g.world?.sky?.dome;
    gtao._overrideVisibility = function () {
      const cache = this._visibilityCache;
      this.scene.traverse((o) => {
        if (!o.visible) return;
        const m = o.material;
        if (o === dome || o.isPoints || o.isLine || o.isLine2 || o.isSprite || o.userData?.noAO
          || (m && !Array.isArray(m) && (m.transparent || m.depthWrite === false))) {
          o.visible = false;
          cache.push(o);
        }
      });
    };
    return gtao;
  }

  _fail(e) {
    if (!this.failed) console.warn('[RenderPipeline] post-processing failed, falling back to plain render:', e?.message ?? e);
    this.failed = true;
    this.initError = this.initError ?? e;
    this._usePlain();
  }

  // ---------------------------------------------------------------------------

  render(dt = 1 / 60) {
    const g = this.game;
    const r = g.renderer;
    r.info.reset?.();
    this._decay(dt);
    this._trackFrameTime();
    // open the exposure as the sun drops, so dusk and night streets stay readable
    const sunY = g.world?.sky?.sunDir?.y ?? 1;
    r.toneMappingExposure = EXPOSURE + LOW_SUN_EXPOSURE * (1 - THREE.MathUtils.smoothstep(sunY, -0.02, 0.45));
    if (this.quality === 'low' || !this.composer || this.failed) {
      r.render(g.scene, g.camera);
      return;
    }
    try {
      this._updateUniforms();
      this.composer.render(dt);
    } catch (e) {
      this._fail(e);
      r.setRenderTarget(null);
      r.render(g.scene, g.camera);
    }
  }

  resize(w, h) {
    if (!this.composer || this.failed) return;
    try { this.composer.setSize(w, h); } catch (e) { this._fail(e); }
  }

  /** Screen flash for big hits. intensity 0..1; color 'white' (default), 'red', hex or THREE.Color. */
  hitFlash(intensity = 0.5, color) {
    const i = Math.min(1, Math.max(0, +intensity || 0));
    if (i <= 0 || i < this.flash * 0.8) return;
    let c = WHITE;
    if (color === 'red') c = RED;
    else if (color != null && color !== 'white') c = color.isColor ? color : new THREE.Color(color);
    this.flashColor.copy(c);
    this.flashEdge = c === RED ? 1 : 0;
    this.flash = Math.max(this.flash, i);
  }

  /** Radial RGB split, 0..1 (adds, capped at 1), decays in ~0.5 s. */
  chromaticPulse(amount = 0.3) {
    const a = Math.max(0, +amount || 0);
    this.ca = Math.min(1, this.ca + a);
  }

  dispose() {
    for (const u of this._unsub) u?.();
    this._unsub.length = 0;
    this.composer?.dispose?.();
  }

  get stats() {
    return { quality: this.quality, composer: !!this.composer && !this.failed, frameMs: +this.frameMs.toFixed(2), scale: SCALE_STEPS[this.scaleIndex] };
  }

  // ---------------------------------------------------------------------------

  _decay(dt) {
    const d = Math.min(Math.max(dt, 0), 0.1);
    this.ca *= Math.exp(-d * 5);
    if (this.ca < 0.002) this.ca = 0;
    this.flash *= Math.exp(-d * (this.flashEdge ? 6 : 9));
    if (this.flash < 0.004) this.flash = 0;
  }

  _camFalloff(pos, range) {
    if (!pos) return 1;
    const d = this.game.camera.position.distanceTo(pos);
    return 1 / (1 + d / range);
  }

  _onDamage(d) {
    if (!d || d.noFx) return;
    const p = d.power ?? 0;
    if (p < 400) return; // beam / punch chip damage arrives every frame: ignore
    const k = Math.min(0.45, Math.log10(p / 400) * 0.14 + 0.04);
    const a = k * this._camFalloff(d.center, 60);
    if (a > this.ca) this.ca = a; // max, not add: rapid hits don't stack into a smear
  }

  _onCollapse(d) {
    const a = 0.25 * this._camFalloff(d?.position, 80);
    if (a > this.ca) this.ca = a;
  }

  _onHeroDamaged(d) {
    const max = this.game.hero?.stats?.maxHealth ?? 1000;
    const i = Math.min(0.45, ((d?.amount ?? 0) / max) * 3);
    if (i > 0.04) this.hitFlash(i, 'red');
  }

  _trackFrameTime() {
    const now = performance.now();
    const ms = this._lastNow ? Math.min(now - this._lastNow, 100) : 16.7;
    this._lastNow = now;
    this.frameMs += (ms - this.frameMs) * 0.05;
    if (!this.dynamicResolution) return;
    const dt = ms / 1000;
    this._cooldown -= dt;
    if (this._cooldown > 0) return;
    const last = SCALE_STEPS.length - 1;
    if (this.frameMs > 20 && this.scaleIndex < last) {
      // dropping right after a raise means the raise didn't fit: wait longer before trying again
      if (this._justRaised) this._raiseWait = Math.min(this._raiseWait * 2, 40);
      this._setScale(this.scaleIndex + 1);
      this._justRaised = false;
      this._steadyT = 0;
      return;
    }
    if (this.scaleIndex > 0) {
      // < 14 ms raises quickly (high refresh displays); steady ~vsync on 60 Hz raises after a wait
      if (this.frameMs < 14) this._steadyT += 10 * dt;
      else if (this.frameMs < 17.5) this._steadyT += dt;
      else this._steadyT = 0;
      if (this._steadyT > this._raiseWait) {
        this._setScale(this.scaleIndex - 1);
        this._justRaised = true;
        this._steadyT = 0;
      }
    } else if (this._cooldown < -8) {
      this._justRaised = false; // held full res for a while: the last raise was fine
    }
  }

  _setScale(i) {
    this.scaleIndex = i;
    this._cooldown = 1.5;
    const pr = this.basePixelRatio * SCALE_STEPS[i];
    try {
      if (this.quality === 'low' || !this.composer || this.failed) this.game.renderer.setPixelRatio(pr);
      else this.composer.setPixelRatio(pr);
    } catch (e) {
      this._fail(e);
    }
  }

  _updateUniforms() {
    const g = this.game;
    const P = this.passes;
    const sky = g.world?.sky;
    const nf = sky?.nightFactor ?? g.world?.nightFactor ?? 0;
    const rain = g.weather?.rain ?? 0;

    // bloom: only genuinely bright things by day (sun, glints, fx), lit windows / lamps at night
    P.bloom.threshold = THREE.MathUtils.lerp(1.6, 0.72, nf);

    const U = P.grade.uniforms;
    U.uLift.value.setScalar(-0.012 + nf * 0.004);
    U.uGammaExp.value.setScalar(1.0);
    U.uGain.value.set(1.035, 1.03, 1.025);
    U.uSat.value = (1.07 - nf * 0.03) * (1 - rain * 0.18);
    U.uShadowTint.value.lerpVectors(DAY_SHADOW, NIGHT_SHADOW, nf);
    U.uHighTint.value.lerpVectors(DAY_HIGH, NIGHT_HIGH, nf);
    U.uCA.value = this.ca * 0.014;
    U.uFlash.value = this.flash * 0.6;
    U.uFlashEdge.value = this.flashEdge;
    U.uFlashColor.value.set(this.flashColor.r, this.flashColor.g, this.flashColor.b);
    this._seed = (this._seed + 1) % 97;
    U.uSeed.value = this._seed;

    if (this.quality === 'high' && P.shafts) this._updateShafts(sky, nf);
  }

  _updateShafts(sky, nf) {
    const P = this.passes;
    const cam = this.game.camera;
    const sunDir = sky?.sunDir;
    let strength = 0;
    if (sunDir && sunDir.y > -0.05) {
      cam.getWorldDirection(this._fwd);
      const facing = this._fwd.dot(sunDir);
      if (facing > 0.05) {
        const v = this._v.copy(cam.position).addScaledVector(sunDir, 1000).project(cam);
        const sx = v.x * 0.5 + 0.5;
        const sy = v.y * 0.5 + 0.5;
        const off = Math.max(0, Math.abs(sx - 0.5) - 0.5, Math.abs(sy - 0.5) - 0.5);
        strength = 0.35 * (1 - nf) * THREE.MathUtils.smoothstep(facing, 0.05, 0.45) * (1 - THREE.MathUtils.smoothstep(off, 0, 0.35));
        P.shafts.uniforms.uSun.value.set(sx, sy);
      }
    }
    P.shafts.enabled = strength > 0.01;
    const U = P.shafts.uniforms;
    U.uStrength.value = strength;
    const s = this.game.renderer.getSize(this._size);
    U.uAspect.value = s.x / Math.max(1, s.y);
    const sc = sky?.uniforms?.uSunColor?.value;
    if (sc) U.uTint.value.set(sc.r, sc.g, sc.b);
  }
}

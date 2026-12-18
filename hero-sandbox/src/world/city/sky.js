import * as THREE from 'three';

/**
 * Sky dome (gradient + sun + moon + stars), fog colour, hemisphere/sun lights and an optional
 * PMREM environment map (so glass/metal materials of other systems reflect the current sky).
 */
const skyVert = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p.xyww; // at far plane
}`;

const skyFrag = /* glsl */ `
#include <common>
uniform vec3 uSunDir;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform vec3 uSunColor;
uniform vec3 uGlow;
uniform float uNight;
uniform float uSunset;
#ifdef USE_FOG
uniform vec3 fogColor;
#endif
varying vec3 vDir;

float hash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  float t = pow(clamp(h, 0.0, 1.0), 0.45);
  vec3 col = mix(uHorizon, uZenith, t);
  float sd = max(dot(d, uSunDir), 0.0);
  // sunset glow around the sun, hugging the horizon
  col += uGlow * pow(sd, 6.0) * uSunset * (1.0 - smoothstep(0.0, 0.5, h)) * 1.4;
  col += uSunColor * pow(sd, 64.0) * 0.35 * (1.0 - uNight);
  // sun disc
  col += uSunColor * smoothstep(0.9993, 0.9997, sd) * 12.0 * (1.0 - uNight * 0.9);
  // moon + stars
  vec3 md = -uSunDir;
  float m = max(dot(d, md), 0.0);
  col += vec3(0.75, 0.8, 0.95) * smoothstep(0.9994, 0.9997, m) * 2.5 * uNight;
  col += vec3(0.3, 0.35, 0.5) * pow(m, 200.0) * 0.4 * uNight;
#ifndef ENV
  vec3 q = floor(d * 420.0);
  float st = step(0.9975, hash(q)) * (0.5 + 0.5 * hash(q + 3.1));
  col += vec3(st) * uNight * smoothstep(0.02, 0.25, h) * 1.6;
#endif
#ifdef ENV
  col = h < 0.0 ? mix(uHorizon, uGround, smoothstep(0.0, -0.15, h)) : col;
#endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#if defined(USE_FOG) && !defined(ENV)
  // blend into the exact fog colour at/below the horizon so fogged geometry meets the sky seamlessly
  float fh = 1.0 - smoothstep(-0.02, 0.16, h);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, fh);
#endif
}`;

const lerpC = (out, a, b, t) => out.copy(a).lerp(b, t);
const C = (h) => new THREE.Color(h);
const PAL = {
  zenithNight: C(0x03060f), zenithTwilight: C(0x26345e), zenithDay: C(0x2a68bd),
  horizonNight: C(0x0b1324), horizonDay: C(0xb9d2ea), horizonSunset: C(0xf29a5c),
  fogNight: C(0x0a1120), fogDay: C(0xaec6dc), fogSunset: C(0xd99a78),
  sunLow: C(0xff9450), sunHigh: C(0xfff3e2), moon: C(0x8ea6e8),
  hemiSkyDay: C(0xd6e8ff), hemiSkyNight: C(0x4a5a8a), hemiGroundDay: C(0x5b544a), hemiGroundNight: C(0x1a1a22),
  ground: C(0x4b4842), glow: C(0xff8a3c),
};

export class SkySystem {
  constructor(game) {
    this.game = game;
    const q = game.quality;
    this.uniforms = {
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uZenith: { value: new THREE.Color() },
      uHorizon: { value: new THREE.Color() },
      uGround: { value: PAL.ground.clone() },
      uSunColor: { value: new THREE.Color() },
      uGlow: { value: PAL.glow.clone() },
      uNight: { value: 0 },
      uSunset: { value: 0 },
    };
    const fogU = THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
    this.material = new THREE.ShaderMaterial({
      uniforms: { ...this.uniforms, ...fogU },
      vertexShader: skyVert,
      fragmentShader: skyFrag,
      side: THREE.BackSide,
      depthWrite: false,
      fog: true,
    });
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), this.material);
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -1000;
    this.dome.name = 'sky';

    // environment map (reflections for PBR materials owned by others)
    this.envEnabled = true;
    this.envScene = new THREE.Scene();
    const envMat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: skyVert.replace('gl_Position = p.xyww;', 'gl_Position = p;'),
      fragmentShader: skyFrag,
      side: THREE.BackSide,
      depthWrite: false,
      defines: { ENV: '' },
    });
    this.envScene.add(new THREE.Mesh(new THREE.SphereGeometry(10, 24, 12), envMat));
    this.pmrem = new THREE.PMREMGenerator(game.renderer);
    this.envRT = null;
    this.lastEnvT = -1;
    this.envEvery = q === 'low' ? 0.05 : 0.02; // in fractions of a day

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.5);
    this.sun.name = 'sun';
    const shadows = q !== 'low';
    this.sun.castShadow = shadows;
    if (shadows) {
      const size = q === 'high' ? 2048 : 1024;
      this.shadowHalf = q === 'high' ? 90 : 65;
      this.sun.shadow.mapSize.set(size, size);
      const cam = this.sun.shadow.camera;
      cam.left = -this.shadowHalf;
      cam.right = this.shadowHalf;
      cam.top = this.shadowHalf;
      cam.bottom = -this.shadowHalf;
      cam.near = 1;
      cam.far = 900;
      cam.updateProjectionMatrix();
      this.sun.shadow.bias = -0.0004;
      this.sun.shadow.normalBias = 0.04;
    }
    this.fogNear = 120;
    this.fogFar = q === 'high' ? 1500 : q === 'medium' ? 1250 : 1000;

    this.sunDir = new THREE.Vector3();
    this.lightDir = new THREE.Vector3();
    this.fogColor = new THREE.Color();
    this.nightFactor = 0;
    this._t = new THREE.Vector3();
    this._r = new THREE.Vector3();
    this._u = new THREE.Vector3();
    this._f = new THREE.Vector3();
  }

  addTo(scene) {
    scene.add(this.dome, this.hemi, this.sun, this.sun.target);
    scene.fog = new THREE.Fog(0xaec6dc, this.fogNear, this.fogFar);
    scene.background = new THREE.Color(0xaec6dc);
    if (this.envEnabled) scene.environmentIntensity = 0.55;
  }

  /** t: 0 = midnight, 0.25 = sunrise (east), 0.5 = noon (sun to the south, over the bay), 0.75 = sunset (west). */
  setTime(t) {
    const a = (t - 0.25) * Math.PI * 2;
    const s = this.sunDir.set(Math.cos(a), Math.sin(a) * 0.88, 0.42).normalize();
    const e = s.y;
    const U = this.uniforms;
    U.uSunDir.value.copy(s);

    const dayK = THREE.MathUtils.smoothstep(e, -0.12, 0.35);
    const sunsetK = Math.exp(-(((e - 0.03) / 0.13) ** 2));
    const night = 1 - THREE.MathUtils.smoothstep(e, -0.16, 0.06);
    this.nightFactor = night;
    U.uNight.value = night;
    U.uSunset.value = sunsetK;

    const z = U.uZenith.value;
    if (e > 0) lerpC(z, PAL.zenithTwilight, PAL.zenithDay, THREE.MathUtils.smoothstep(e, 0, 0.35));
    else lerpC(z, PAL.zenithTwilight, PAL.zenithNight, THREE.MathUtils.smoothstep(-e, 0, 0.2));
    const h = U.uHorizon.value;
    lerpC(h, PAL.horizonNight, PAL.horizonDay, dayK).lerp(PAL.horizonSunset, sunsetK * 0.75);
    lerpC(this.fogColor, PAL.fogNight, PAL.fogDay, dayK).lerp(PAL.fogSunset, sunsetK * 0.45);
    lerpC(U.uSunColor.value, PAL.sunLow, PAL.sunHigh, THREE.MathUtils.smoothstep(e, 0.0, 0.4));

    const scene = this.game.scene;
    scene.fog.color.copy(this.fogColor);
    scene.background.copy(this.fogColor);

    // key light: sun by day, moon by night
    if (e > -0.03) {
      this.lightDir.copy(s);
      this.sun.color.copy(U.uSunColor.value);
      this.sun.intensity = 2.7 * THREE.MathUtils.smoothstep(e, -0.03, 0.18);
    } else {
      this.lightDir.copy(s).negate();
      this.lightDir.y = Math.max(this.lightDir.y, 0.25);
      this.lightDir.normalize();
      this.sun.color.copy(PAL.moon);
      this.sun.intensity = 0.55 * THREE.MathUtils.smoothstep(-e, 0.03, 0.2);
    }
    lerpC(this.hemi.color, PAL.hemiSkyNight, PAL.hemiSkyDay, dayK);
    lerpC(this.hemi.groundColor, PAL.hemiGroundNight, PAL.hemiGroundDay, dayK);
    this.hemi.intensity = THREE.MathUtils.lerp(0.75, 1.15, dayK);
    if (this.envEnabled) scene.environmentIntensity = THREE.MathUtils.lerp(0.25, 0.55, dayK);
    U.uGround.value.copy(PAL.ground).multiplyScalar(THREE.MathUtils.lerp(0.15, 1, dayK));
  }

  /** Re-render the PMREM environment occasionally (cheap: a 10 m sphere into a cube map). */
  updateEnv(t, force = false) {
    if (!this.envEnabled) return;
    const dt = Math.abs(t - this.lastEnvT);
    if (!force && Math.min(dt, 1 - dt) < this.envEvery) return;
    this.lastEnvT = t;
    const rt = this.pmrem.fromScene(this.envScene, 0, 0.1, 50);
    this.game.scene.environment = rt.texture;
    this.envRT?.dispose();
    this.envRT = rt;
  }

  /** Keep the dome on the camera and the shadow frustum glued to `focus` (texel-snapped). */
  follow(camera, focus) {
    this.dome.position.copy(camera.position);
    const sun = this.sun;
    const f = this._f.copy(this.lightDir).negate(); // light travel direction
    if (sun.castShadow) {
      const r = this._r.crossVectors(f, THREE.Object3D.DEFAULT_UP);
      if (r.lengthSq() < 1e-6) r.set(1, 0, 0);
      r.normalize();
      const u = this._u.crossVectors(r, f).normalize();
      const texel = (this.shadowHalf * 2) / sun.shadow.mapSize.x;
      const tr = Math.round(focus.dot(r) / texel) * texel;
      const tu = Math.round(focus.dot(u) / texel) * texel;
      const tf = focus.dot(f);
      this._t.copy(r).multiplyScalar(tr).addScaledVector(u, tu).addScaledVector(f, tf);
    } else this._t.copy(focus);
    sun.target.position.copy(this._t);
    sun.position.copy(this._t).addScaledVector(this.lightDir, 400);
    sun.target.updateMatrixWorld();
  }
}

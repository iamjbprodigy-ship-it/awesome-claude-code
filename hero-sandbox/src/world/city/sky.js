import * as THREE from 'three';
import { FOG, SKY_GLSL, CLOUD_GLSL, CLOUD_H, skyRadiance } from './atmosphere.js';
import { noiseTexture, kelvinToRGB } from './noise.js';

/**
 * Physical sky (Rayleigh + Mie + ozone single scattering), procedural cloud deck, sun / moon discs,
 * twinkling stars, Kelvin-temperature sun & moon light, sky-tinted hemisphere fill, exponential
 * height fog coloured from the sky horizon (warm inscatter toward the sun) and a throttled PMREM
 * environment map re-rendered from the same sky shader.
 *
 * Output is linear HDR (the RenderPipeline tone-maps + auto-exposes once in its composite pass).
 */
const skyVert = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
#ifdef ENV
  gl_Position = p;
#else
  gl_Position = p.xyww; // at far plane
#endif
}`;

const skyFrag = /* glsl */ `
${SKY_GLSL}
${CLOUD_GLSL}
uniform vec3 uCloudLit;
uniform vec3 uCloudAmb;
uniform vec2 uCamXZ;
uniform float uCamY;
uniform float uTime;
uniform vec3 uFogCol;
uniform vec3 uFogSunCol;
uniform vec3 uGround;
uniform vec3 uMoonCol;
varying vec3 vDir;

float hash3(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }

vec4 cloudLayer(vec3 d) {
  if (d.y <= 0.0 || uCloudCover < 0.01) return vec4(0.0);
  float t = (${CLOUD_H.toFixed(1)} - uCamY) / max(d.y, 0.03);
  vec2 wp = uCamXZ + d.xz * t;
  float dens = cloudDensity(wp);
#ifdef ENV
  float dens2 = dens;
#else
  float dens2 = cloudDensity(wp + uCloudSun.xz * 220.0);
#endif
  float mu = dot(d, uSunDir);
  float silver = (pow(max(mu, 0.0), 14.0) * 1.8 + pow(max(mu, 0.0), 3.0) * 0.25) * (1.0 - dens);
  vec3 c = uCloudAmb * (1.0 - 0.35 * dens) + uCloudLit * ((1.0 - dens2 * 0.7) * 0.85 + silver);
  float fade = smoothstep(0.0, 0.1, d.y) * (1.0 - smoothstep(9000.0, 26000.0, t));
  return vec4(c, clamp(dens * fade, 0.0, 1.0));
}

void main() {
  vec3 d = normalize(vDir);
  vec3 dh = normalize(vec3(d.x, max(d.y, 0.004), d.z));
  vec3 col = skyRadiance(dh);
  float sunVis = smoothstep(-0.03, 0.02, uSunDir.y) * (1.0 - uOvercast);
  float mu = dot(d, uSunDir);
#ifdef ENV
  col += sunTransmittance(uSunDir.y) * uSunE * 3.0 * smoothstep(0.995, 0.9993, mu) * sunVis;
#else
  // sun disc (HDR, blooms) + a tight aureole
  col += sunTransmittance(uSunDir.y) * uSunE * (70.0 * smoothstep(0.99955, 0.99975, mu) + 0.5 * pow(max(mu, 0.0), 400.0)) * sunVis;
  // moon disc with a little crater mottling
  float mm = dot(d, uMoonDir);
  float crater = texture2D(uCloudTex, (d.xz - uMoonDir.xz) * 22.0).b;
  col += uMoonCol * smoothstep(0.99962, 0.99978, mm) * (1.2 + 0.9 * crater) * uNight * (1.0 - uOvercast * 0.9);
  col += uMoonCol * pow(max(mm, 0.0), 90.0) * 0.04 * uNight * (1.0 - uOvercast);
  // stars
  vec3 q = floor(d * 360.0);
  float hs = hash3(q);
  float st = step(0.9968, hs) * (0.55 + 0.45 * sin(uTime * (2.0 + hs * 5.0) + hs * 80.0));
  col += vec3(0.9, 0.95, 1.0) * st * uNight * smoothstep(0.03, 0.3, d.y) * 1.3 * (1.0 - uOvercast);
#endif
  vec4 cl = cloudLayer(d);
  col = mix(col, cl.rgb + vec3(0.6, 0.65, 1.0) * uLightning * 1.5, cl.a);
  // seamless horizon: blend into the height-fog colour (with its warm inscatter lobe)
  vec3 fogT = mix(uFogCol, uFogSunCol, pow(max(dot(normalize(vec3(d.x, 0.0, d.z) + 1e-5), uSunDir), 0.0), 6.0));
#ifdef ENV
  if (d.y < 0.0) col = mix(fogT, uGround, smoothstep(0.0, -0.2, d.y));
  else col = mix(col, fogT, 1.0 - smoothstep(-0.01, 0.08, d.y));
#else
  col = mix(col, fogT, 1.0 - smoothstep(-0.015, 0.07 + 0.12 * uOvercast, d.y));
#endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const sstep = THREE.MathUtils.smoothstep;
const MOON_TINT = new THREE.Color(0.78, 0.88, 1.15);

export class SkySystem {
  constructor(game) {
    this.game = game;
    const q = game.quality;
    this.quality = q;
    this.cloudTex = noiseTexture();
    this.uniforms = {
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
      uSunE: { value: 16 },
      uMoonE: { value: 0.12 },
      uNight: { value: 0 },
      uHaze: { value: 1 },
      uOvercast: { value: 0 },
      uOvercastCol: { value: new THREE.Color(0.5, 0.52, 0.55) },
      uNightCol: { value: new THREE.Color(0.0018, 0.0032, 0.0075) },
      uTwilight: { value: 0 },
      uLightning: { value: 0 },
      uCloudTex: { value: this.cloudTex },
      uCloudOff: { value: new THREE.Vector2() },
      uCloudCover: { value: 0.35 },
      uCloudSun: { value: new THREE.Vector3(0, 1, 0) },
      uCloudShadow: { value: 0.55 },
      uCloudLit: { value: new THREE.Color() },
      uCloudAmb: { value: new THREE.Color() },
      uCamXZ: { value: new THREE.Vector2() },
      uCamY: { value: 0 },
      uTime: { value: 0 },
      uFogCol: { value: new THREE.Color() },
      uFogSunCol: { value: new THREE.Color() },
      uGround: { value: new THREE.Color(0.05, 0.05, 0.045) },
      uMoonCol: { value: kelvinToRGB(4100).multiply(MOON_TINT).multiplyScalar(1.1) },
    };
    /** Cloud-shadow uniforms other materials may sample (see City.cloudShadowUniforms). */
    this.cloudUniforms = {
      uCloudTex: this.uniforms.uCloudTex, uCloudOff: this.uniforms.uCloudOff, uCloudCover: this.uniforms.uCloudCover,
      uCloudSun: this.uniforms.uCloudSun, uCloudShadow: this.uniforms.uCloudShadow,
    };
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms, vertexShader: skyVert, fragmentShader: skyFrag, side: THREE.BackSide, depthWrite: false,
    });
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), this.material);
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -1000;
    this.dome.name = 'sky';

    // environment map (reflections / IBL for PBR materials owned by everyone)
    this.envEnabled = true;
    this.envScene = new THREE.Scene();
    const envMat = new THREE.ShaderMaterial({
      uniforms: this.uniforms, vertexShader: skyVert, fragmentShader: skyFrag, side: THREE.BackSide, depthWrite: false, defines: { ENV: '' },
    });
    this.envScene.add(new THREE.Mesh(new THREE.SphereGeometry(10, 24, 12), envMat));
    this.pmrem = new THREE.PMREMGenerator(game.renderer);
    this.envRT = null;
    this.lastEnvT = -1;
    this.lastEnvKey = 0;
    this.envEvery = q === 'low' ? 0.04 : 0.015; // fractions of a day (600 s day: 24 s / 9 s)

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.5);
    this.sun.name = 'sun';

    // weather inputs (written by Weather)
    this.wx = { cover: 0.35, haze: 1, overcast: 0, fogMul: 1, sunDim: 0, lightning: 0, wind: new THREE.Vector2(6, 2) };

    this.sunDir = new THREE.Vector3();
    this.moonDir = new THREE.Vector3();
    this.lightDir = new THREE.Vector3();
    this.fogColor = new THREE.Color();
    this.sunColor = new THREE.Color(); // key-light colour (Kelvin) * 1
    this.sunsetK = 0;
    this.dayK = 1;
    this.nightFactor = 0;
    this._c = new THREE.Color();
    this._c2 = new THREE.Color();
    this._d = new THREE.Vector3();
    this._gradeBase = null;
  }

  addTo(scene) {
    scene.add(this.dome, this.hemi, this.sun, this.sun.target);
    scene.fog = new THREE.Fog(0x9fbcd8, 500, 2400);
    scene.background = new THREE.Color(0x9fbcd8);
    if (this.envEnabled) scene.environmentIntensity = 0.55;
  }

  /** t: 0 = midnight, 0.25 = sunrise (east), 0.5 = noon (sun to the south, over the bay), 0.75 = sunset (west). */
  setTime(t, time = 0) {
    const a = (t - 0.25) * Math.PI * 2;
    const s = this.sunDir.set(Math.cos(a), Math.sin(a) * 0.88, 0.42).normalize();
    const e = s.y;
    const U = this.uniforms, W = this.wx;
    U.uSunDir.value.copy(s);
    const m = this.moonDir.set(-s.x, -s.y * 0.9 + 0.12, -s.z * 0.5 - 0.25).normalize();
    U.uMoonDir.value.copy(m);
    U.uTime.value = time;

    const dayK = sstep(e, -0.12, 0.3);
    this.dayK = dayK;
    this.sunsetK = Math.exp(-(((e - 0.04) / 0.12) ** 2));
    const night = 1 - sstep(e, -0.16, 0.06);
    this.nightFactor = night;
    U.uNight.value = night;
    U.uTwilight.value = sstep(e, -0.24, -0.03) * (1 - sstep(e, -0.03, 0.1));
    U.uHaze.value = W.haze;
    U.uOvercast.value = W.overcast;
    U.uCloudCover.value = W.cover;
    U.uLightning.value = W.lightning;
    const grey = 0.55 * sstep(e, -0.1, 0.35) + 0.04 * U.uTwilight.value;
    U.uOvercastCol.value.setRGB(0.9 * grey + 0.002, 0.94 * grey + 0.003, grey + 0.006);

    // ---- key light: Kelvin sun by day, cool moon by night (ShadowSystem positions it)
    const overDim = 1 - 0.8 * W.overcast;
    if (e > -0.03) {
      const K = THREE.MathUtils.lerp(2000, 5800, sstep(e, 0.0, 0.45));
      kelvinToRGB(K, this.sunColor);
      this.lightDir.copy(s);
      this.sun.color.copy(this.sunColor);
      this.sun.intensity = 2.9 * sstep(e, -0.03, 0.16) * overDim;
    } else {
      this.lightDir.copy(m);
      if (this.lightDir.y < 0.25) { this.lightDir.y = 0.25; this.lightDir.normalize(); }
      this.sunColor.copy(U.uMoonCol.value).multiplyScalar(1 / 1.1);
      this.sun.color.copy(this.sunColor);
      this.sun.intensity = 0.42 * sstep(-e, 0.03, 0.2) * (1 - 0.7 * W.overcast);
    }
    U.uCloudSun.value.copy(this.lightDir);
    U.uCloudShadow.value = 0.6 * sstep(e, -0.02, 0.12) * (1 - 0.85 * W.overcast);

    // ---- sky-derived colours (JS port of the shader model)
    const d = this._d;
    const zen = skyRadiance(d.set(0, 1, 0), U, this._c);
    const zr = zen.r, zg = zen.g, zb = zen.b;
    let shx = s.x, shz = s.z;
    const sl = Math.hypot(shx, shz) || 1;
    shx /= sl; shz /= sl;
    const away = skyRadiance(d.set(-shx, 0.05, -shz).normalize(), U, this._c2);
    const side = skyRadiance(d.set(-shz, 0.05, shx).normalize(), U, this._c);
    this.fogColor.copy(away).lerp(side, 0.5);
    const toward = skyRadiance(d.set(shx, 0.05, shz).normalize(), U, this._c);
    const fl = Math.max(this.fogColor.r, this.fogColor.g, this.fogColor.b) * 2.2 + 1e-4;
    const tl = Math.max(toward.r, toward.g, toward.b);
    if (tl > fl) toward.multiplyScalar(fl / tl);
    U.uFogCol.value.copy(this.fogColor);
    U.uFogSunCol.value.copy(toward);
    FOG.sunColor[0] = toward.r; FOG.sunColor[1] = toward.g; FOG.sunColor[2] = toward.b;
    FOG.sunDir[0] = s.x; FOG.sunDir[1] = s.y; FOG.sunDir[2] = s.z;
    FOG.height[0] = 0.0008 * W.fogMul * (1 + 0.6 * night);
    const scene = this.game.scene;
    scene.fog.color.copy(this.fogColor);
    scene.background.copy(this.fogColor);

    // ---- cloud lighting
    const sunE = this.sun.intensity;
    U.uCloudLit.value.copy(this.sunColor).multiplyScalar(sunE * 0.38);
    U.uCloudAmb.value.setRGB(zr * 0.5 + this.fogColor.r * 0.6, zg * 0.5 + this.fogColor.g * 0.6, zb * 0.5 + this.fogColor.b * 0.6);

    // ---- hemisphere fill tinted by the sky; ground bounce from the sun
    const hr = zr * 0.45 + this.fogColor.r * 0.55, hg = zg * 0.45 + this.fogColor.g * 0.55, hb = zb * 0.45 + this.fogColor.b * 0.55;
    const hmax = Math.max(hr, hg, hb, 1e-5);
    const lum = hr * 0.2126 + hg * 0.7152 + hb * 0.0722;
    this.hemi.color.setRGB(hr / hmax, hg / hmax, hb / hmax, THREE.LinearSRGBColorSpace);
    if (night > 0.5) this.hemi.color.lerp(this._c.setRGB(0.42, 0.52, 0.85, THREE.LinearSRGBColorSpace), (night - 0.5) * 2);
    this.hemi.groundColor.copy(this.sunColor).multiplyScalar(0.3 * sunE / 2.9 + 0.04).multiply(this._c.setRGB(0.55, 0.5, 0.42));
    this.hemi.intensity = Math.max(Math.min(lum * 1.9, 1.35), THREE.MathUtils.lerp(0.18, 0.42, night));
    U.uGround.value.copy(this.hemi.groundColor).multiplyScalar(0.35);
    if (this.envEnabled) scene.environmentIntensity = THREE.MathUtils.lerp(0.65, 0.9, night) * (1 + 0.3 * W.overcast);

    this._grade(night, W);
  }

  /** Blue-hour / overcast grade, applied as an offset on top of the Rendering agent's base grade. */
  _grade(night, W) {
    const g = this.game.renderPipeline?.grade;
    if (!g) return;
    if (!this._gradeBase) this._gradeBase = { temperature: g.temperature ?? 0, saturation: g.saturation ?? 1 };
    const blue = this.uniforms.uTwilight.value;
    g.temperature = this._gradeBase.temperature + 0.1 * this.sunsetK * (1 - W.overcast) - 0.1 * blue - 0.06 * night;
    g.saturation = this._gradeBase.saturation * (1 - 0.18 * W.overcast);
  }

  /** Re-render the PMREM environment occasionally (cheap: a 10 m sphere into a cube map). */
  updateEnv(t, force = false) {
    if (!this.envEnabled) return;
    const dt = Math.abs(t - this.lastEnvT);
    const key = this.wx.cover * 3 + this.wx.overcast * 5;
    if (!force && Math.min(dt, 1 - dt) < this.envEvery && Math.abs(key - this.lastEnvKey) < 0.25) return;
    this.lastEnvT = t;
    this.lastEnvKey = key;
    const lightning = this.uniforms.uLightning.value;
    this.uniforms.uLightning.value = 0;
    const rt = this.pmrem.fromScene(this.envScene, 0, 0.1, 50);
    this.uniforms.uLightning.value = lightning;
    this.game.scene.environment = rt.texture;
    this.envRT?.dispose();
    this.envRT = rt;
  }

  /** Keep the dome on the camera; feed camera position to the cloud layer; scroll clouds. */
  follow(camera, dt = 0) {
    this.dome.position.copy(camera.position);
    const U = this.uniforms;
    U.uCamXZ.value.set(camera.position.x, camera.position.z);
    U.uCamY.value = camera.position.y;
    const w = this.wx.wind;
    U.uCloudOff.value.x -= (w.x * 2.2 * dt) / 2600;
    U.uCloudOff.value.y -= (w.y * 2.2 * dt) / 2600;
  }
}

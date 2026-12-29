import * as THREE from 'three';
import { loadTexture, loadHDR } from '../../core/Assets.js';

/**
 * Sky dome (scattering-style gradient, sun + halo, drifting procedural clouds, moon, twinkling stars,
 * lightning glow), height fog, hemisphere/sun lights that follow the sky, and an occasionally refreshed
 * PMREM environment map (so glass/metal materials of other systems reflect the current sky).
 *
 * By day and at sunset the dome and the environment map use photo skies from public/assets/surfaces
 * (tonemapped panorama for the visible dome, HDRI for lighting), rotated so their sun sits at the game's
 * sun azimuth; night, overcast and failed loads use the procedural sky.
 *
 * Weather (src/world/Weather.js) feeds clouds / rain / lightning through setWeather() and the
 * uCloudOffset uniform. Time of day is driven by City (city.timeOfDay, dayLength, daySpeed, setTimeOfDay).
 */

// ------------------------------------------------------------------ height fog (global chunk patch)
// Fog is denser near the ground and thins with altitude (analytic exponential height fog integrated along
// the view ray). Works for every built-in material and any ShaderMaterial that includes the standard
// fog_pars_vertex / fog_vertex / fog_pars_fragment / fog_fragment chunks (mvPosition must exist, as the
// stock fog_vertex already requires). Linear THREE.Fog: near/far keep their meaning at street level.
if (!THREE.ShaderChunk.__heightFog) {
  THREE.ShaderChunk.__heightFog = true;
  THREE.ShaderChunk.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
	varying float vFogDepth;
	varying vec3 vFogWorldRel;
#endif
`;
  THREE.ShaderChunk.fog_vertex = /* glsl */ `
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	vFogWorldRel = mvPosition.xyz * mat3( viewMatrix ); // camera -> vertex offset in world axes
#endif
`;
  THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec3 vFogWorldRel;
	#ifndef HFOG_K
		#define HFOG_K 0.022
		#define HFOG_DENSITY 0.4
	#endif
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
#endif
`;
  THREE.ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
	float fogDist = length( vFogWorldRel );
	float fogY0 = max( cameraPosition.y, -20.0 );
	float fogY1 = max( cameraPosition.y + vFogWorldRel.y, -20.0 );
	float fogDy = fogY1 - fogY0;
	float fogE0 = exp( - HFOG_K * fogY0 );
	float fogE1 = exp( - HFOG_K * fogY1 );
	float fogAvg = abs( fogDy ) > 0.5 ? ( fogE0 - fogE1 ) / ( HFOG_K * fogDy ) : 0.5 * ( fogE0 + fogE1 );
	fogAvg = clamp( fogAvg, 0.0, 1.6 );
	#ifdef FOG_EXP2
		float fogFactor = 1.0 - exp( - fogDensity * fogDensity * fogDist * fogDist * ( 0.35 + 0.65 * fogAvg ) );
	#else
		float fogThin = 1.0 - min( fogAvg, 1.0 );
		float fogLin = smoothstep( fogNear, fogFar * ( 1.0 + 0.5 * fogThin ), fogDist );
		float fogHaze = 1.0 - exp( - fogDist * fogAvg * HFOG_DENSITY / fogFar );
		float fogFactor = max( max( fogLin, fogHaze ), smoothstep( fogFar * 1.3, fogFar * 1.8, fogDist ) );
	#endif
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
#endif
`;
}

// ------------------------------------------------------------------ sky shader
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
uniform float uTime;
uniform float uCloudCover;
uniform vec2 uCloudOffset;
uniform float uOvercast;
uniform float uFlash;
uniform vec3 uFlashDir;
uniform sampler2D uPhotoDay;
uniform sampler2D uPhotoSunset;
uniform float uDayMix;
uniform float uSunsetMix;
uniform float uDayRot;
uniform float uSunsetRot;
#ifdef USE_FOG
uniform vec3 fogColor;
#endif
varying vec3 vDir;

float skyHash3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float skyHash2(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float skyNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = skyHash2(i);
  float b = skyHash2(i + vec2(1.0, 0.0));
  float c = skyHash2(i + vec2(0.0, 1.0));
  float d = skyHash2(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float skyFbm(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < CLOUD_OCT; i++) {
    s += a * skyNoise(p);
    p = p * 2.03 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return s;
}

// ENV: full HDR equirect (linear, sun clamped: the directional light is the sun).
// Dome: upper hemisphere of the tonemapped panorama.
vec3 photoSky(sampler2D map, vec3 d, float rot) {
  float u = (atan(d.z, d.x) + rot) * RECIPROCAL_PI2 + 0.5;
#ifdef ENV
  float v = asin(clamp(d.y, -1.0, 1.0)) * RECIPROCAL_PI + 0.5;
  return min(texture2D(map, vec2(u, v)).rgb, vec3(5.0));
#else
  float v = clamp(asin(clamp(d.y, 0.0, 1.0)) / (0.5 * PI), 0.004, 0.996);
  vec3 c = texture2D(map, vec2(u, v)).rgb;
  return c * (0.9 + 0.35 * c); // bright clouds keep some punch through tone mapping
#endif
}

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  float hc = max(h, 0.0);
  float mu = dot(d, uSunDir);
  float day = 1.0 - uNight;

  // --- scattering-style gradient: optical depth grows towards the horizon (airmass whitening)
  vec3 col = mix(uHorizon, uZenith, pow(hc, 0.5));
  col = mix(col, uHorizon * 1.08, exp(-hc * 16.0) * 0.3 * day);
  // Rayleigh phase (1 + cos^2): brighter towards and away from the sun
  col *= 1.0 + 0.2 * day * mu * mu;
  // overcast: greyer, flatter sky
  float lum = dot(col, vec3(0.3, 0.55, 0.15));
  col = mix(col, vec3(lum) * vec3(0.92, 0.95, 1.0), uOvercast * 0.65);

  // Mie forward scattering (Henyey-Greenstein, g = 0.8): sun halo / aureole
  float g = 0.8;
  float hg = (1.0 - g * g) / pow(max(1.0 + g * g - 2.0 * g * mu, 1e-4), 1.5);
  float halo = hg * 0.011 * day * (1.0 - 0.6 * uOvercast);

  // sunrise / sunset glow hugging the horizon, strongest in the sun's azimuth
  vec2 sh = normalize(uSunDir.xz + vec2(1e-5));
  vec2 dh = normalize(d.xz + vec2(1e-5));
  float az = dot(sh, dh);
  float band = exp(-hc * 5.5);
  col += uGlow * uSunset * band * (0.22 + 1.15 * pow(max(az, 0.0), 4.0)) * (1.0 - 0.5 * uOvercast);
  // anti-twilight arch (pink belt) opposite the sun
  col += vec3(0.32, 0.17, 0.24) * uSunset * pow(max(-az, 0.0), 2.0) * exp(-abs(h - 0.07) * 14.0) * 0.4;

  float cloudA = 0.0;
  vec3 cloudCol = vec3(0.0);
#ifndef ENV
  // --- clouds: fbm on a virtual cloud plane, drifting with the wind
  if (h > 0.0 && uCloudCover > 0.01) {
    vec2 cuv = d.xz / (h + 0.08) * 0.55 + uCloudOffset;
    float n = skyFbm(cuv);
    float t0 = mix(0.74, 0.3, uCloudCover);
    cloudA = smoothstep(t0, t0 + 0.22, n) * smoothstep(0.0, 0.14, h);
    float thick = smoothstep(t0, t0 + 0.45, n);
    vec3 cDay = mix(vec3(1.0), uSunColor, 0.35) * (1.05 - 0.5 * thick) * (1.0 - 0.45 * uOvercast);
    cDay += uZenith * 0.22 + uSunColor * hg * 0.02 * (1.0 - thick);
    cDay += uGlow * uSunset * (0.7 - 0.35 * thick);
    vec3 cNight = vec3(0.012, 0.014, 0.022) + vec3(0.02, 0.022, 0.032) * (1.0 - thick);
    cloudCol = mix(cDay, cNight, uNight);
    float fl = uFlash * (0.4 + 1.6 * pow(max(dot(d, uFlashDir), 0.0), 5.0));
    cloudCol += vec3(0.8, 0.85, 1.0) * fl * (1.2 - 0.6 * thick);
  }
#else
  if (h > 0.0) {
    cloudA = uCloudCover * 0.55 * smoothstep(0.0, 0.14, h);
    vec3 cAvg = mix(vec3(1.0), uSunColor, 0.35) * 0.8 * (1.0 - 0.45 * uOvercast) + uZenith * 0.22;
    cloudCol = mix(cAvg, vec3(0.015, 0.018, 0.028), uNight);
  }
#endif

  // photo skies replace the gradient + procedural clouds by day / at sunset (not when overcast)
  float clear = 1.0 - uOvercast;
  float pd = uDayMix * clear;
  float ps = uSunsetMix * clear;
  if (pd > 0.001) col = mix(col, photoSky(uPhotoDay, d, uDayRot) * DAY_GAIN, pd);
  if (ps > 0.001) col = mix(col, photoSky(uPhotoSunset, d, uSunsetRot) * SUNSET_GAIN, ps);
  float photoK = max(pd, ps);
  cloudA *= 1.0 - photoK;

  // sun halo + disc, hidden behind clouds
  float vis = 1.0 - cloudA;
  col += uSunColor * halo * (0.35 + 0.65 * vis) * (1.0 - 0.6 * photoK);
  float disc = smoothstep(0.99935, 0.99968, mu);
  col += uSunColor * disc * 12.0 * (1.0 - uNight * 0.9) * vis * (1.0 - uOvercast * 0.8);

  // moon (opposite the sun) with soft glow and a little surface detail
  vec3 md = -uSunDir;
  float m = dot(d, md);
  float moonDisc = smoothstep(0.99935, 0.99962, m);
  float moonTex = 0.82 + 0.18 * skyNoise(d.xy * 1400.0 + d.z * 700.0);
  col += vec3(0.78, 0.82, 0.95) * moonDisc * moonTex * 2.6 * uNight * (1.0 - 0.85 * cloudA);
  float mg = max(m, 0.0);
  col += vec3(0.25, 0.3, 0.45) * (pow(mg, 90.0) * 0.25 + pow(mg, 900.0) * 0.5) * uNight * (1.0 - 0.5 * uOvercast);

#ifndef ENV
  // twinkling stars (soft points inside a 3D hash grid)
  vec3 sp = d * 360.0;
  vec3 q = floor(sp);
  float r = skyHash3(q);
  vec3 f = fract(sp) - 0.5;
  vec3 ft = f - d * dot(f, d);
  float pt = 1.0 - smoothstep(0.08, 0.42, length(ft));
  float tw = 0.6 + 0.4 * sin(uTime * (1.3 + 4.0 * fract(r * 91.7)) + r * 628.0);
  vec3 starTint = mix(vec3(1.0, 0.86, 0.72), vec3(0.75, 0.86, 1.0), fract(r * 13.1));
  float star = step(0.9968, r) * (0.45 + 0.55 * fract(r * 57.3)) * pt * tw;
  col += starTint * star * uNight * smoothstep(0.02, 0.25, h) * 2.2 * (1.0 - cloudA) * (1.0 - uOvercast);

  // lightning lights up the whole sky (strongest towards the strike)
  col += vec3(0.6, 0.66, 0.85) * uFlash * (0.25 + 0.9 * pow(max(dot(d, uFlashDir), 0.0), 4.0));
#endif

  col = mix(col, cloudCol, cloudA * 0.94);

#ifdef ENV
  // below the horizon: the city ground bounce instead of the panorama's lower half
  if (h < 0.0) col = mix(uHorizon, uGround, smoothstep(0.0, 0.15, -h));
#endif
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#if defined(USE_FOG) && !defined(ENV)
  // blend into the exact fog colour at/below the horizon so fogged geometry meets the sky seamlessly
  float fh = 1.0 - smoothstep(-0.01, 0.09, h);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, fh);
#endif
}`;

const lerpC = (out, a, b, t) => out.copy(a).lerp(b, t);
const C = (h) => new THREE.Color(h);
const PAL = {
  zenithNight: C(0x02050d), zenithTwilight: C(0x23305c), zenithDay: C(0x2463b8),
  horizonNight: C(0x0a1222), horizonTwilight: C(0x3a3f6e), horizonDay: C(0xaecbea), horizonSunset: C(0xff9450),
  fogNight: C(0x0a1120), fogDay: C(0x9fb6d2), fogSunset: C(0xdc9a76), fogRain: C(0x7e8894),
  sunLow: C(0xff7a38), sunMid: C(0xffc58a), sunHigh: C(0xfff0da), moon: C(0x8ea6e8),
  hemiSkyDay: C(0xd6e8ff), hemiSkyNight: C(0x4a5a8a), hemiGroundDay: C(0x5b544a), hemiGroundNight: C(0x1a1a22),
  ground: C(0x4b4842), glow: C(0xff7a30), white: C(0xffffff),
};
// azimuth of the sun in each panorama (radians, atan(z, x) in three's equirect convention)
const PHOTO_SUN_AZ = { day: 0.597, sunset: 0.66 };
const lumOf = (c) => c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;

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
      uTime: { value: 0 },
      uCloudCover: { value: 0.32 },
      uCloudOffset: { value: new THREE.Vector2(0, 0) },
      uOvercast: { value: 0 },
      uFlash: { value: 0 },
      uFlashDir: { value: new THREE.Vector3(0, 1, 0) },
      uDayMix: { value: 0 },
      uSunsetMix: { value: 0 },
      uDayRot: { value: 0 },
      uSunsetRot: { value: 0 },
    };
    const defines = { CLOUD_OCT: q === 'high' ? 5 : q === 'medium' ? 4 : 3, DAY_GAIN: '1.0', SUNSET_GAIN: '1.0' };
    // separate textures for the dome (sharp LDR) and the environment bake (HDR)
    const blank = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    blank.needsUpdate = true;
    const domePhotos = { uPhotoDay: { value: blank }, uPhotoSunset: { value: blank } };
    const envPhotos = { uPhotoDay: { value: blank }, uPhotoSunset: { value: blank } };
    this.hasPhoto = { day: false, sunset: false };
    const fogU = THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
    this.material = new THREE.ShaderMaterial({
      uniforms: { ...this.uniforms, ...domePhotos, ...fogU },
      vertexShader: skyVert,
      fragmentShader: skyFrag,
      defines,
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
      uniforms: { ...this.uniforms, ...envPhotos },
      vertexShader: skyVert.replace('gl_Position = p.xyww;', 'gl_Position = p;'),
      fragmentShader: skyFrag,
      side: THREE.BackSide,
      depthWrite: false,
      // the sunset HDRI is far brighter than the day one
      defines: { ...defines, ENV: '', DAY_GAIN: '1.25', SUNSET_GAIN: '0.45' },
    });
    this.envScene.add(new THREE.Mesh(new THREE.SphereGeometry(10, 24, 12), envMat));
    this.pmrem = new THREE.PMREMGenerator(game.renderer);
    this._loadPhotos(domePhotos, envPhotos);
    this.envRT = null;
    this.lastEnvT = -1;
    this.envEvery = q === 'low' ? 0.05 : 0.02; // legacy (fraction of a day); refresh is now angle based
    this.envAngle = THREE.MathUtils.degToRad(q === 'low' ? 6 : 3); // re-bake when the sun moved this much
    this._envSun = new THREE.Vector3(0, -2, 0); // impossible direction -> first call bakes
    this._envOvercast = -1;

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2.5);
    this.sun.name = 'sun';
    const shadows = q !== 'low';
    this.sun.castShadow = shadows;
    this.shadowHalf = 60;
    if (shadows) {
      const size = q === 'high' ? 2048 : 1024;
      // tighter frustum = sharper shadows near the hero; follow() slides it ahead of the camera
      this.shadowHalf = q === 'high' ? 75 : 55;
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
    this.fogNear = 260;
    this.fogFar = q === 'high' ? 1700 : q === 'medium' ? 1450 : 1150;

    // weather inputs (Weather calls setWeather() every frame)
    this.cloudCover = 0.32;
    this.overcast = 0;
    this.rain = 0;
    this.flash = 0;

    this.sunDir = new THREE.Vector3();
    this.lightDir = new THREE.Vector3();
    this.fogColor = new THREE.Color();
    this.nightFactor = 0;
    this._t = new THREE.Vector3();
    this._r = new THREE.Vector3();
    this._u = new THREE.Vector3();
    this._f = new THREE.Vector3();
    this._fwd = new THREE.Vector3();
    this._c1 = new THREE.Color();
    this._c2 = new THREE.Color();
  }

  _loadPhotos(dome, env) {
    for (const [name, key] of [['day', 'uPhotoDay'], ['sunset', 'uPhotoSunset']]) {
      Promise.all([loadTexture(`surfaces/sky_${name}.webp`, { color: true }), loadHDR(`surfaces/sky_${name}.hdr`)]).then(
        ([ldr, hdr]) => {
          if (!ldr || !hdr) return; // keep the procedural sky
          ldr.generateMipmaps = false; // no seam where the azimuth wraps
          ldr.minFilter = THREE.LinearFilter;
          hdr.wrapS = THREE.RepeatWrapping;
          dome[key].value = ldr;
          env[key].value = hdr;
          this.hasPhoto[name] = true;
          this._envSun.set(0, -2, 0); // re-bake on the next frame
        },
      );
    }
  }

  addTo(scene) {
    scene.add(this.dome, this.hemi, this.sun, this.sun.target);
    scene.fog = new THREE.Fog(0xaec6dc, this.fogNear, this.fogFar);
    scene.background = new THREE.Color(0xaec6dc);
    if (this.envEnabled) scene.environmentIntensity = 0.55;
  }

  /**
   * Weather inputs (Weather calls this every frame).
   * cloud 0..1 coverage, rain 0..1, flash 0..1 lightning brightness, flashDir unit Vector3 (optional).
   */
  setWeather(cloud, rain, flash = 0, flashDir = null) {
    this.cloudCover = cloud;
    this.rain = rain;
    this.overcast = THREE.MathUtils.clamp(Math.max(rain * 1.1, (cloud - 0.55) * 1.6), 0, 1);
    this.flash = flash;
    const U = this.uniforms;
    U.uCloudCover.value = cloud;
    U.uOvercast.value = this.overcast;
    U.uFlash.value = flash;
    if (flashDir) U.uFlashDir.value.copy(flashDir);
  }

  /** t: 0 = midnight, 0.25 = sunrise (east), 0.5 = noon (sun to the south, over the bay), 0.75 = sunset (west). */
  setTime(t) {
    const a = (t - 0.25) * Math.PI * 2;
    const s = this.sunDir.set(Math.cos(a), Math.sin(a) * 0.88, 0.42).normalize();
    const e = s.y;
    const U = this.uniforms;
    const ss = THREE.MathUtils.smoothstep;
    U.uSunDir.value.copy(s);
    U.uTime.value = this.game.world?.time ?? 0;
    const oc = this.overcast;

    const dayK = ss(e, -0.12, 0.35);
    const sunsetK = Math.exp(-(((e - 0.03) / 0.13) ** 2));
    const night = 1 - ss(e, -0.16, 0.06);
    this.nightFactor = night;
    U.uNight.value = night;
    U.uSunset.value = sunsetK;

    // zenith: deep blue by day, indigo twilight, near-black night
    const z = U.uZenith.value;
    if (e > 0) lerpC(z, PAL.zenithTwilight, PAL.zenithDay, ss(e, 0, 0.35));
    else lerpC(z, PAL.zenithTwilight, PAL.zenithNight, ss(-e, 0, 0.2));
    // horizon: pale by day, orange where the sun crosses it, violet just after sunset
    const h = U.uHorizon.value;
    if (e > -0.02) lerpC(h, PAL.horizonTwilight, PAL.horizonDay, ss(e, -0.02, 0.3));
    else lerpC(h, PAL.horizonTwilight, PAL.horizonNight, ss(-e, 0.02, 0.2));
    h.lerp(PAL.horizonSunset, sunsetK * 0.8);
    // glow: deep red-orange when the sun touches the horizon, golden a bit higher up
    U.uGlow.value.copy(PAL.glow).lerp(PAL.sunMid, ss(e, 0.02, 0.2) * 0.6);

    lerpC(this.fogColor, PAL.fogNight, PAL.fogDay, dayK).lerp(PAL.fogSunset, sunsetK * 0.45);
    if (oc > 0) {
      // rain: grey, flatter haze (keeps the day/night brightness)
      this._c1.copy(PAL.fogRain).multiplyScalar(THREE.MathUtils.lerp(0.18, 1, dayK));
      this.fogColor.lerp(this._c1, oc * 0.6);
    }
    // sun colour: red at the horizon -> amber -> warm white
    const sc = U.uSunColor.value;
    if (e < 0.12) lerpC(sc, PAL.sunLow, PAL.sunMid, ss(e, -0.02, 0.12));
    else lerpC(sc, PAL.sunMid, PAL.sunHigh, ss(e, 0.12, 0.45));

    const scene = this.game.scene;
    if (scene.fog) {
      scene.fog.color.copy(this.fogColor);
      scene.fog.near = this.fogNear * (1 - 0.5 * this.rain);
      scene.fog.far = this.fogFar * (1 - 0.42 * this.rain);
    }
    if (scene.background?.isColor) scene.background.copy(this.fogColor);

    // key light: sun by day, moon by night; clouds dim it
    if (e > -0.03) {
      this.lightDir.copy(s);
      this.sun.color.copy(sc);
      this.sun.intensity = 3.7 * ss(e, -0.03, 0.18) * (1 - 0.7 * oc);
    } else {
      this.lightDir.copy(s).negate();
      this.lightDir.y = Math.max(this.lightDir.y, 0.25);
      this.lightDir.normalize();
      this.sun.color.copy(PAL.moon);
      this.sun.intensity = 1.0 * ss(-e, 0.03, 0.2) * (1 - 0.6 * oc);
    }

    // sky light: hue from the actual sky gradient (half-desaturated), brightness from the day/night palette
    const target = lerpC(this._c2, PAL.hemiSkyNight, PAL.hemiSkyDay, dayK);
    const sky = this._c1.copy(z).lerp(h, 0.45);
    const grey = lumOf(sky);
    sky.r = THREE.MathUtils.lerp(grey, sky.r, 0.55);
    sky.g = THREE.MathUtils.lerp(grey, sky.g, 0.55);
    sky.b = THREE.MathUtils.lerp(grey, sky.b, 0.55);
    this.hemi.color.copy(sky).multiplyScalar(lumOf(target) / Math.max(lumOf(sky), 1e-4)).lerp(target, 0.35);
    // ground bounce: warm at sunrise/sunset, tinted by the sun
    lerpC(this.hemi.groundColor, PAL.hemiGroundNight, PAL.hemiGroundDay, dayK);
    this.hemi.groundColor.multiply(this._c1.copy(PAL.white).lerp(sc, 0.3 * (1 - night)));
    // overcast: flatter, slightly brighter diffuse sky light
    this.hemi.intensity = THREE.MathUtils.lerp(1.5, 0.45, dayK) * (1 + 0.25 * oc * dayK);
    if (this.envEnabled) scene.environmentIntensity = THREE.MathUtils.lerp(0.5, 1.0, dayK) * (1 - 0.2 * oc);
    else this.hemi.intensity *= 2.2;

    // photo skies: cross-fade by sun elevation and turn their sun to the game's sun azimuth
    U.uDayMix.value = this.hasPhoto.day ? ss(e, 0.08, 0.32) : 0;
    U.uSunsetMix.value = this.hasPhoto.sunset ? ss(e, -0.1, -0.01) * (1 - ss(e, 0.1, 0.3)) : 0;
    const az = Math.atan2(s.z, s.x);
    U.uDayRot.value = PHOTO_SUN_AZ.day - az;
    U.uSunsetRot.value = PHOTO_SUN_AZ.sunset - az;
    U.uGround.value.copy(PAL.ground).multiplyScalar(THREE.MathUtils.lerp(0.15, 1, dayK));
  }

  /**
   * Re-render the PMREM environment occasionally (cheap: a 10 m sphere into a cube map): only when the sun
   * moved more than envAngle since the last bake or cloud cover changed noticeably. Never every frame.
   */
  updateEnv(t, force = false) {
    if (!this.envEnabled) return;
    const moved = this._envSun.y < -1.5 || this._envSun.angleTo(this.sunDir) > this.envAngle;
    const ocChanged = Math.abs(this.overcast - this._envOvercast) > 0.08;
    if (!force && !moved && !ocChanged) return;
    this.lastEnvT = t;
    this._envSun.copy(this.sunDir);
    this._envOvercast = this.overcast;
    const rt = this.pmrem.fromScene(this.envScene, 0, 0.1, 50);
    this.game.scene.environment = rt.texture;
    this.envRT?.dispose();
    this.envRT = rt;
  }

  /**
   * Keep the dome on the camera and the shadow frustum around `focus`, pushed a little ahead of where the
   * camera looks and texel-snapped so shadows don't shimmer as it moves.
   */
  follow(camera, focus) {
    this.dome.position.copy(camera.position);
    const sun = this.sun;
    const f = this._f.copy(this.lightDir).negate(); // light travel direction
    if (sun.castShadow) {
      const fw = camera.getWorldDirection(this._fwd);
      fw.y = 0;
      const fl = fw.length();
      const c = this._t.copy(focus);
      if (fl > 1e-4) c.addScaledVector(fw, (this.shadowHalf * 0.3) / fl);
      const r = this._r.crossVectors(f, THREE.Object3D.DEFAULT_UP);
      if (r.lengthSq() < 1e-6) r.set(1, 0, 0);
      r.normalize();
      const u = this._u.crossVectors(r, f).normalize();
      const texel = (this.shadowHalf * 2) / sun.shadow.mapSize.x;
      const tr = Math.round(c.dot(r) / texel) * texel;
      const tu = Math.round(c.dot(u) / texel) * texel;
      const tf = c.dot(f);
      this._t.copy(r).multiplyScalar(tr).addScaledVector(u, tu).addScaledVector(f, tf);
    } else this._t.copy(focus);
    sun.target.position.copy(this._t);
    sun.position.copy(this._t).addScaledVector(this.lightDir, 400);
    sun.target.updateMatrixWorld();
  }
}

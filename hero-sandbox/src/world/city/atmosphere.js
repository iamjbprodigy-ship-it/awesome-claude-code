import * as THREE from 'three';

/**
 * Global atmosphere plumbing (Environment agent).
 *
 * 1. Exponential HEIGHT FOG with sun-direction inscattering, patched into three's fog chunks so EVERY
 *    material with `fog: true` (ours and other systems') gets it for free. The extra uniforms are shared
 *    by reference (Float32Arrays survive UniformsUtils.clone), so updating FOG.* updates all programs.
 *    ShaderMaterials that merge UniformsLib.fog get them too; ones that don't simply fall back to the
 *    scene's linear THREE.Fog (near/far) — no errors either way.
 * 2. Shared GLSL: physical-ish sky radiance (Rayleigh + Mie single scattering with air-mass optical
 *    depths + ozone), procedural cloud layer and cloud-shadow lookup, plus a JS port of the sky model
 *    used to derive fog / hemisphere colours that match the dome exactly.
 */
export const FOG = {
  height: new Float32Array([0.0009, 0.012, 0, 1]), // density @ base, falloff (1/m), base height, max opacity
  sunDir: new Float32Array([0, 1, 0]),
  sunColor: new Float32Array([1, 1, 1]), // fog colour looking toward the sun (inscatter)
};

const FOG_PARS_VERT = /* glsl */ `
#ifdef USE_FOG
	varying float vFogDepth;
	varying vec3 vFogWorld;
#endif`;
const FOG_VERT = /* glsl */ `
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	vFogWorld = ( vec4( mvPosition.xyz, 0.0 ) * viewMatrix ).xyz;
#endif`;
const FOG_PARS_FRAG = /* glsl */ `
#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec3 vFogWorld;
	uniform vec4 fogHeight;
	uniform vec3 fogSunDir;
	uniform vec3 fogSunColor;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
#endif`;
const FOG_FRAG = /* glsl */ `
#ifdef USE_FOG
	#ifdef FOG_EXP2
		float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
	#else
		float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
	#endif
	vec3 fogTint = fogColor;
	if ( fogHeight.x > 0.0 ) {
		float fDist = length( vFogWorld );
		vec3 fDir = vFogWorld / max( fDist, 1e-4 );
		float fDy = fogHeight.y * vFogWorld.y;
		float fOD = fogHeight.x * exp( - fogHeight.y * ( cameraPosition.y - fogHeight.z ) ) * fDist
			* ( abs( fDy ) > 1e-4 ? ( 1.0 - exp( - fDy ) ) / fDy : 1.0 );
		fogFactor = max( min( 1.0 - exp( - fOD ), fogHeight.w ), fogFactor );
		fogTint = mix( fogColor, fogSunColor, pow( max( dot( fDir, fogSunDir ), 0.0 ), 6.0 ) );
	}
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogTint, fogFactor );
#endif`;

let patched = false;
export function fogUniforms() {
  return {
    fogHeight: { value: FOG.height },
    fogSunDir: { value: FOG.sunDir },
    fogSunColor: { value: FOG.sunColor },
  };
}
export function patchFog() {
  if (patched) return;
  patched = true;
  THREE.ShaderChunk.fog_pars_vertex = FOG_PARS_VERT;
  THREE.ShaderChunk.fog_vertex = FOG_VERT;
  THREE.ShaderChunk.fog_pars_fragment = FOG_PARS_FRAG;
  THREE.ShaderChunk.fog_fragment = FOG_FRAG;
  const extra = fogUniforms();
  Object.assign(THREE.UniformsLib.fog, extra);
  for (const k of Object.keys(THREE.ShaderLib)) {
    const u = THREE.ShaderLib[k].uniforms;
    if (u && u.fogColor) Object.assign(u, fogUniforms());
  }
}
patchFog();

// ------------------------------------------------------------------------------------------------
// Sky model (GLSL) — keep in sync with skyRadiance() below.
// ------------------------------------------------------------------------------------------------
export const CLOUD_H = 1400; // cloud deck height (m)
export const CLOUD_TILE = 2600; // metres per noise tile

export const CLOUD_GLSL = /* glsl */ `
uniform sampler2D uCloudTex;
uniform vec2 uCloudOff;
uniform float uCloudCover;
uniform vec3 uCloudSun;
uniform float uCloudShadow;
float cloudDensity(vec2 wxz) {
  vec2 uv = wxz / ${CLOUD_TILE.toFixed(1)} + uCloudOff;
  float n = texture2D(uCloudTex, uv).r * 0.68 + texture2D(uCloudTex, uv * 3.3 + vec2(0.37, 0.11) + uCloudOff * 0.7).g * 0.32;
  return smoothstep(1.0 - uCloudCover, 1.0 - uCloudCover + 0.32, n);
}
float cloudShadowAt(vec3 wp) {
  vec2 hit = wp.xz + uCloudSun.xz / max(uCloudSun.y, 0.18) * (${CLOUD_H.toFixed(1)} - wp.y);
  return 1.0 - cloudDensity(hit) * uCloudShadow;
}`;

export const SKY_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform float uSunE;
uniform float uMoonE;
uniform float uNight;
uniform float uHaze;
uniform float uOvercast;
uniform vec3 uOvercastCol;
uniform vec3 uNightCol;
uniform float uTwilight;
uniform float uLightning;
const vec3 kTauR = vec3(0.0464, 0.108, 0.265);
const vec3 kTauO = vec3(0.0168, 0.048, 0.0024);
float airmass(float y) {
  y = max(y, 0.0);
  float el = degrees(asin(min(y, 1.0)));
  return 1.0 / (y + 0.50572 * pow(el + 6.07995, -1.6364));
}
vec3 sunTransmittance(float sy) {
  return exp(-(kTauR + 0.02 * uHaze + kTauO) * airmass(sy));
}
vec3 atmo(vec3 d, vec3 s, float E) {
  float tM = 0.02 * uHaze;
  float mu = dot(d, s);
  float pr = 0.0597 * (1.0 + mu * mu);
  const float g = 0.76;
  float pm = 0.0796 * (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu, 1.5);
  vec3 Ts = exp(-(kTauR + tM + kTauO) * airmass(s.y));
  vec3 sc = (kTauR * pr + tM * pm) / (kTauR + tM);
  return E * Ts * sc * (1.0 - exp(-(kTauR + tM) * airmass(d.y) * 2.5));
}
vec3 skyRadiance(vec3 d) {
  float sunVis = smoothstep(-0.1, 0.02, uSunDir.y);
  vec3 col = atmo(d, uSunDir, uSunE) * sunVis;
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3(l), col, 1.25), 0.0);
  col += atmo(d, uMoonDir, uMoonE) * uNight;
  float hz = 1.0 - smoothstep(0.0, 0.3, d.y);
  col += (uNightCol + vec3(0.010, 0.007, 0.0045) * hz) * uNight;
  vec3 sh = normalize(vec3(uSunDir.x, 0.0, uSunDir.z) + 1e-5);
  float az = max(dot(normalize(vec3(d.x, 0.0, d.z) + 1e-5), sh), 0.0);
  vec3 twc = mix(vec3(0.010, 0.020, 0.058), vec3(0.030, 0.034, 0.062), hz) + vec3(0.10, 0.045, 0.035) * pow(az, 3.0) * hz;
  col += twc * uTwilight;
  col = mix(col, uOvercastCol * (0.82 + 0.3 * d.y), uOvercast);
  col += vec3(0.55, 0.6, 0.9) * uLightning * (0.4 + 0.6 * d.y);
  return col;
}`;

// ---------------------------------------------------------------- JS port (for fog / hemi colours)
const TR = [0.0464, 0.108, 0.265], TO = [0.0168, 0.048, 0.0024];
function airmass(y) {
  y = Math.max(y, 0);
  const el = (Math.asin(Math.min(y, 1)) * 180) / Math.PI;
  return 1 / (y + 0.50572 * Math.pow(el + 6.07995, -1.6364));
}
function atmo(d, s, E, haze, out) {
  const tM = 0.02 * haze;
  const mu = d.x * s.x + d.y * s.y + d.z * s.z;
  const pr = 0.0597 * (1 + mu * mu);
  const g = 0.76;
  const pm = (0.0796 * (1 - g * g)) / Math.pow(1 + g * g - 2 * g * mu, 1.5);
  const ms = airmass(s.y), mv = airmass(d.y);
  const r = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const Ts = Math.exp(-(TR[i] + tM + TO[i]) * ms);
    const sc = (TR[i] * pr + tM * pm) / (TR[i] + tM);
    r[i] = E * Ts * sc * (1 - Math.exp(-(TR[i] + tM) * mv * 2.5));
  }
  return out.setRGB(r[0], r[1], r[2], THREE.LinearSRGBColorSpace);
}
const _a = new THREE.Color(), _b = new THREE.Color();
/** Same as GLSL skyRadiance (minus lightning). `U` = the sky uniform object. */
export function skyRadiance(d, U, out = new THREE.Color()) {
  const s = U.uSunDir.value;
  const sunVis = THREE.MathUtils.smoothstep(s.y, -0.1, 0.02);
  atmo(d, s, U.uSunE.value, U.uHaze.value, out).multiplyScalar(sunVis);
  const l = out.r * 0.2126 + out.g * 0.7152 + out.b * 0.0722;
  out.setRGB(Math.max(0, l + (out.r - l) * 1.25), Math.max(0, l + (out.g - l) * 1.25), Math.max(0, l + (out.b - l) * 1.25), THREE.LinearSRGBColorSpace);
  const n = U.uNight.value;
  out.add(atmo(d, U.uMoonDir.value, U.uMoonE.value, U.uHaze.value, _a).multiplyScalar(n));
  const hz = 1 - THREE.MathUtils.smoothstep(d.y, 0, 0.3);
  out.add(_a.copy(U.uNightCol.value).add(_b.setRGB(0.01 * hz, 0.007 * hz, 0.0045 * hz, THREE.LinearSRGBColorSpace)).multiplyScalar(n));
  let shx = s.x, shz = s.z;
  const sl = Math.hypot(shx, shz) || 1;
  shx /= sl; shz /= sl;
  const dl = Math.hypot(d.x, d.z) || 1;
  const az = Math.max((d.x * shx + d.z * shz) / dl, 0);
  const tw = U.uTwilight.value;
  const p3 = az * az * az * hz;
  out.r += (0.01 + 0.02 * hz + 0.1 * p3) * tw;
  out.g += (0.02 + 0.014 * hz + 0.045 * p3) * tw;
  out.b += (0.058 + 0.004 * hz + 0.035 * p3) * tw;
  const oc = U.uOvercast.value;
  if (oc > 0) out.lerp(_a.copy(U.uOvercastCol.value).multiplyScalar(0.82 + 0.3 * d.y), oc);
  return out;
}

/** Sun transmittance colour (JS port) at elevation sy. */
export function sunTransmittance(sy, haze, out = new THREE.Color()) {
  const m = airmass(sy), tM = 0.02 * haze;
  return out.setRGB(Math.exp(-(TR[0] + tM + TO[0]) * m), Math.exp(-(TR[1] + tM + TO[1]) * m), Math.exp(-(TR[2] + tM + TO[2]) * m), THREE.LinearSRGBColorSpace);
}

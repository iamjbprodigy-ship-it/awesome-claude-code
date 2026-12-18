import { CLOUD_GLSL } from './atmosphere.js';

/**
 * onBeforeCompile patches for the Environment agent's own static materials:
 *   - cloud shadows (scrolling noise light-cookie projected along the key light) on direct light
 *   - wetness: darker albedo, low roughness + puddles (noise mask) + raindrop ring ripples (Standard only)
 * Also exported for other systems: applyCloudShadows(material, cloudUniforms) (opt-in, cheap).
 */
export const RAIN_GLSL = /* glsl */ `
float sHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 rainRipple(vec2 p, float t) {
  vec2 cell = floor(p);
  vec2 f = fract(p) - 0.5;
  float h = sHash(cell);
  float ph = fract(t * 1.3 + h);
  vec2 o = vec2(sHash(cell + 3.1), sHash(cell + 7.7)) - 0.5;
  vec2 dv = f - o * 0.5;
  float d = length(dv);
  float x = d - ph * 0.5;
  float ring = sin(x * 45.0) * exp(-abs(x) * 20.0) * (1.0 - ph);
  return dv / max(d, 1e-3) * ring;
}`;

const WET = {
  road: { dark: 0.5, rough: '0.05', puddle: 1 },
  pave: { dark: 0.62, rough: '0.18', puddle: 0.6 },
  grass: { dark: 0.8, rough: '0.5', puddle: 0 },
  steel: { dark: 0.85, rough: '0.25', puddle: 0 },
};

export function patchSurface(mat, kind, shared) {
  const w = WET[kind] ?? WET.pave;
  const std = !!mat.isMeshStandardMaterial;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared.cloud, { uWet: shared.uWet, uSTime: shared.uTime, uRainAmt: shared.uRain });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSWorld;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvSWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    let f = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vSWorld;
uniform float uWet;
uniform float uSTime;
uniform float uRainAmt;
${CLOUD_GLSL}
${RAIN_GLSL}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
  float sPud = ${w.puddle.toFixed(2)} * smoothstep(0.5, 0.62, texture2D(uCloudTex, vSWorld.xz * 0.031).g + texture2D(uCloudTex, vSWorld.xz * 0.11).b * 0.22);
  float sWet = uWet * mix(0.72, 1.0, sPud);
  diffuseColor.rgb *= mix(1.0, ${w.dark.toFixed(2)}, sWet);`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
  float sCS = cloudShadowAt(vSWorld);
  reflectedLight.directDiffuse *= sCS;
  reflectedLight.directSpecular *= sCS;`);
    if (std) {
      f = f
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
  roughnessFactor = mix(roughnessFactor, mix(0.3, ${w.rough}, sPud), sWet);`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  if (uRainAmt > 0.01 && sPud > 0.01) {
    vec2 rg = rainRipple(vSWorld.xz * 2.2, uSTime) * sPud * uRainAmt;
    normal = normalize(normal + (viewMatrix * vec4(-rg.x, 0.0, -rg.y, 0.0)).xyz * 0.5);
  }`);
    }
    shader.fragmentShader = f;
  };
  mat.customProgramCacheKey = () => `env-surface-${kind}-${std}`;
  mat.needsUpdate = true;
  return mat;
}

/**
 * Opt-in cloud shadows for any built-in lit material (Lambert/Phong/Standard). `cloud` is
 * city.cloudShadowUniforms. Chains an existing onBeforeCompile.
 */
export function applyCloudShadows(mat, cloud) {
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey.bind(mat);
  const k0 = prevKey();
  mat.onBeforeCompile = function (shader, r) {
    prev?.call(this, shader, r);
    Object.assign(shader.uniforms, cloud);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCSWorld;')
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
  { vec4 cw = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    cw = instanceMatrix * cw;
  #endif
    vCSWorld = (modelMatrix * cw).xyz; }`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vCSWorld;\n${CLOUD_GLSL}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
  { float cs = cloudShadowAt(vCSWorld); reflectedLight.directDiffuse *= cs; reflectedLight.directSpecular *= cs; }`);
  };
  mat.customProgramCacheKey = () => k0 + '|cloudshadow';
  mat.needsUpdate = true;
  return mat;
}

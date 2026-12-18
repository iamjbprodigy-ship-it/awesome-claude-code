/** Shared GLSL snippets for the fx shaders (premultiplied "alpha + additive in one draw" blending). */
import * as THREE from 'three';

/** ONE, ONE_MINUS_SRC_ALPHA: output (rgb*a, a*(1-add)) => add=0 alpha blend, add=1 pure additive. */
export function premulBlend(mat) {
  mat.blending = THREE.CustomBlending;
  mat.blendEquation = THREE.AddEquation;
  mat.blendSrc = THREE.OneFactor;
  mat.blendDst = THREE.OneMinusSrcAlphaFactor;
  mat.blendSrcAlpha = THREE.OneFactor;
  mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
  return mat;
}

export const FOG_VERT_PARS = `
#ifdef USE_FOG
varying float vFogDepth;
#endif
`;
export const FOG_VERT = `
#ifdef USE_FOG
vFogDepth = -mvPos.z;
#endif
`;
export const FOG_FRAG_PARS = `
#ifdef USE_FOG
uniform vec3 fogColor; varying float vFogDepth;
#ifdef FOG_EXP2
uniform float fogDensity;
#else
uniform float fogNear; uniform float fogFar;
#endif
#endif
float fxFog(){
#ifdef USE_FOG
#ifdef FOG_EXP2
  return 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
#else
  return smoothstep(fogNear, fogFar, vFogDepth);
#endif
#else
  return 0.0;
#endif
}
vec3 fxFogColor(){
#ifdef USE_FOG
  return fogColor;
#else
  return vec3(0.0);
#endif
}`;

/** Finalize: fog (alpha part fogs toward fog colour, additive part fades out), tonemap, premultiply. */
export const FINAL = `
  float ff = fxFog();
  col = mix(col, fxFogColor(), ff * (1.0 - add)) * (1.0 - ff * add);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * (1.0 - add));
`;

export function fogUniforms() {
  return THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
}

import * as THREE from 'three';

/** Opaque animated water: procedural wave normals, fresnel sky reflection, sun glint, fog. */
const vert = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
varying vec3 vWorld;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const frag = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uDeep;
uniform vec3 uShallow;
uniform vec3 uSky;
uniform vec3 uHorizon;
uniform float uNight;
varying vec3 vWorld;

vec2 wave(vec2 p, vec2 d, float f, float a, float s) {
  float ph = dot(p, d) * f + uTime * s;
  return d * cos(ph) * a * f;
}

void main() {
  vec2 p = vWorld.xz;
  vec3 V = cameraPosition - vWorld;
  float dist = length(V);
  V /= dist;
  vec2 g = vec2(0.0);
  g += wave(p, normalize(vec2(0.8, 0.6)), 0.21, 0.35, 1.3);
  g += wave(p, normalize(vec2(-0.5, 0.85)), 0.33, 0.22, 1.7);
  g += wave(p, normalize(vec2(0.95, -0.3)), 0.61, 0.12, 2.3);
  g += wave(p, normalize(vec2(-0.2, -0.98)), 1.13, 0.06, 3.1);
  g += wave(p, normalize(vec2(0.6, -0.8)), 2.3, 0.025, 4.2);
  g *= 1.0 / (1.0 + dist * 0.006); // calm down far away (anti-alias)
  vec3 N = normalize(vec3(-g.x, 1.0, -g.y));
  float fres = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  vec3 R = reflect(-V, N);
  vec3 refl = mix(uHorizon, uSky, smoothstep(0.0, 0.6, R.y));
  vec3 base = mix(uDeep, uShallow, 0.35 + 0.25 * N.x);
  vec3 col = mix(base, refl, clamp(fres * 1.15, 0.0, 1.0));
  float spec = pow(max(dot(R, uSunDir), 0.0), 220.0);
  col += uSunColor * spec * 6.0 * (1.0 - uNight) * step(0.0, uSunDir.y);
  // moon glint
  col += vec3(0.6, 0.7, 0.9) * pow(max(dot(R, -uSunDir), 0.0), 300.0) * uNight * 1.5;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

export function makeWaterMaterial(sky) {
  const m = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uTime: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color(1, 1, 1) },
        uDeep: { value: new THREE.Color(0x163447) },
        uShallow: { value: new THREE.Color(0x2b5a66) },
        uSky: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uNight: { value: 0 },
      },
    ]),
    vertexShader: vert,
    fragmentShader: frag,
    fog: true,
  });
  const deepDay = new THREE.Color(0x163447), deepNight = new THREE.Color(0x03070c);
  const shDay = new THREE.Color(0x2b5a66), shNight = new THREE.Color(0x06101a);
  m.userData.update = (time) => {
    const u = m.uniforms, s = sky.uniforms;
    u.uTime.value = time;
    u.uSunDir.value.copy(s.uSunDir.value);
    u.uSunColor.value.copy(s.uSunColor.value);
    u.uSky.value.copy(s.uZenith.value);
    u.uHorizon.value.copy(s.uHorizon.value);
    u.uNight.value = s.uNight.value;
    u.uDeep.value.copy(deepDay).lerp(deepNight, s.uNight.value);
    u.uShallow.value.copy(shDay).lerp(shNight, s.uNight.value);
  };
  return m;
}

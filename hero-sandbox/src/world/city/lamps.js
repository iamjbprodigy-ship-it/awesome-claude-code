import * as THREE from 'three';
import { kelvinToRGB } from './noise.js';

/**
 * Street-lamp LIGHT (cosmetic layer; Destruction owns the physical lamppost props at city.lampSpots).
 *   - halo billboards at the lamp-head position (additive, 1 instanced draw)
 *   - fake light pools on the ground (additive radial decals, 1 instanced draw); brighter when wet
 *   - up to N real PointLights (high 3 / medium 2 / low 0) parked at the lamps nearest the hero
 *   city.lampBroken(position) hides the light of the lamp at that spot (call when a lamppost breaks).
 * Head geometry matches Props.js lampGeo: arm reaches 1.5 m toward the road, head at ~7.0 m.
 */
const HEAD_Y = 6.95, HEAD_OUT = 1.5, POOL_OUT = 2.6;

const poolVert = /* glsl */ `
varying vec2 vUv;
varying float vFade;
uniform vec3 uCamPos;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vFade = 1.0 - smoothstep(180.0, 320.0, distance(wp.xyz, uCamPos));
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const poolFrag = /* glsl */ `
uniform vec3 uColor;
uniform float uWet;
varying vec2 vUv;
varying float vFade;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  float a = exp(-r * r * 3.2) * (1.0 - smoothstep(0.75, 1.0, r));
  gl_FragColor = vec4(uColor * a * vFade * (1.0 + uWet * 0.9), 1.0);
}`;
const haloVert = /* glsl */ `
uniform vec3 uCamPos;
uniform float uSize;
varying vec2 vUv;
varying float vFade;
void main() {
  vUv = uv;
  vec3 c = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
  float s = instanceMatrix[0][0];
  vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float d = distance(c, uCamPos);
  vFade = (1.0 - smoothstep(350.0, 650.0, d)) * s;
  float size = uSize * (1.0 + d * 0.004);
  vec3 wp = c + (right * position.x + up * position.y) * size;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;
const haloFrag = /* glsl */ `
uniform vec3 uColor;
varying vec2 vUv;
varying float vFade;
void main() {
  float r = length(vUv * 2.0 - 1.0);
  float a = exp(-r * r * 9.0) * 1.6 + exp(-r * 3.5) * 0.25;
  a *= 1.0 - smoothstep(0.8, 1.0, r);
  gl_FragColor = vec4(uColor * a * vFade, 1.0);
}`;

export class StreetLamps {
  constructor(city) {
    this.city = city;
    const game = city.game;
    this.game = game;
    const q = game.quality;
    const spots = city.lampSpots ?? [];
    this.lamps = spots.map((s) => {
      const r = s.rotationY ?? 0;
      const fx = Math.sin(r), fz = Math.cos(r);
      return {
        head: new THREE.Vector3(s.position.x + fx * HEAD_OUT, HEAD_Y, s.position.z + fz * HEAD_OUT),
        pool: new THREE.Vector3(s.position.x + fx * POOL_OUT, 0.05, s.position.z + fz * POOL_OUT),
        base: s.position,
        rot: r,
        on: true,
      };
    });
    this.color = kelvinToRGB(3200);
    const n = this.lamps.length;
    this.group = new THREE.Group();
    this.group.name = 'street-lamp-light';
    game.scene.add(this.group);
    if (!n) return;
    const camU = { value: new THREE.Vector3() };
    this.camU = camU;
    this.poolMat = new THREE.ShaderMaterial({
      vertexShader: poolVert, fragmentShader: poolFrag, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      uniforms: { uColor: { value: new THREE.Color() }, uWet: { value: 0 }, uCamPos: camU },
    });
    this.haloMat = new THREE.ShaderMaterial({
      vertexShader: haloVert, fragmentShader: haloFrag, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uColor: { value: new THREE.Color() }, uSize: { value: 1.6 }, uCamPos: camU },
    });
    const pg = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.pools = new THREE.InstancedMesh(pg, this.poolMat, n);
    this.halos = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), this.haloMat, n);
    this._m = new THREE.Matrix4();
    for (let i = 0; i < n; i++) this._place(i, true);
    for (const im of [this.pools, this.halos]) {
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      im.frustumCulled = false;
      im.renderOrder = 3;
      this.group.add(im);
    }
    this.pools.name = 'lamp-pools';
    this.halos.name = 'lamp-halos';

    this.realCount = q === 'high' ? 3 : q === 'medium' ? 2 : 0;
    this.lights = [];
    for (let i = 0; i < this.realCount; i++) {
      const l = new THREE.PointLight(this.color, 0, 26, 2);
      l.name = 'lamp-light';
      this.group.add(l);
      this.lights.push(l);
    }
    this._pickT = 0;
  }

  _place(i, on) {
    const L = this.lamps[i], m = this._m;
    L.on = on;
    const k = on ? 1 : 0;
    const q = new THREE.Quaternion().setFromAxisAngle(THREE.Object3D.DEFAULT_UP, L.rot);
    m.compose(L.pool, q, new THREE.Vector3(7.5 * k, 1, 10 * k));
    this.pools.setMatrixAt(i, m);
    m.makeScale(k, k, k).setPosition(L.head);
    this.halos.setMatrixAt(i, m);
  }

  /** Hide the light of the lamp nearest `pos` (within 3 m). Returns true if one was found. */
  broken(pos) {
    let best = -1, bd = 9;
    this.lamps.forEach((L, i) => {
      if (!L.on) return;
      const d = (L.base.x - pos.x) ** 2 + (L.base.z - pos.z) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    if (best < 0) return false;
    this._place(best, false);
    this.pools.instanceMatrix.needsUpdate = true;
    this.halos.instanceMatrix.needsUpdate = true;
    return true;
  }

  update(dt, night, wet, focus, camera) {
    if (!this.pools) return;
    const on = THREE.MathUtils.smoothstep(night, 0.35, 0.75);
    this.group.visible = on > 0.001;
    this.camU.value.copy(camera.position);
    this.poolMat.uniforms.uColor.value.copy(this.color).multiplyScalar(0.55 * on);
    this.poolMat.uniforms.uWet.value = wet;
    this.haloMat.uniforms.uColor.value.copy(this.color).multiplyScalar(2.2 * on);
    if (!this.lights.length) return;
    this._pickT -= dt;
    if (this._pickT <= 0) {
      this._pickT = 0.3;
      const near = [];
      for (const L of this.lamps) {
        if (!L.on) continue;
        const d = (L.head.x - focus.x) ** 2 + (L.head.z - focus.z) ** 2;
        if (d > 60 * 60) continue;
        near.push([d, L]);
      }
      near.sort((a, b) => a[0] - b[0]);
      this.lights.forEach((l, i) => {
        const L = near[i]?.[1];
        l.userData.lamp = L ?? null;
        if (L) l.position.copy(L.head).y -= 0.4;
      });
    }
    for (const l of this.lights) l.intensity = l.userData.lamp ? 60 * on : 0;
  }
}

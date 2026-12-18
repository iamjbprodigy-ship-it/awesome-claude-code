import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { FS_VERT, LUM_FRAG, ADAPT_FRAG } from './shaders.js';

const LUM_W = 32;
const LUM_H = 16;

/**
 * GPU-only eye adaptation: scene -> 32x16 center-weighted log-luminance grid -> 1x1 exposure (EV),
 * eased over time in a ping-pong pair. No CPU readback (no pipeline stalls on mobile).
 * `texture` (.r = EV) is sampled by the bloom prefilter and the composite pass.
 */
export class AutoExposure {
  constructor() {
    const opts = { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false };
    this.lumRT = new THREE.WebGLRenderTarget(LUM_W, LUM_H, opts);
    this.rts = [new THREE.WebGLRenderTarget(1, 1, opts), new THREE.WebGLRenderTarget(1, 1, opts)];
    this.idx = 0;
    this.reset = true;
    this.lumMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT, fragmentShader: LUM_FRAG, depthTest: false, depthWrite: false, toneMapped: false,
      uniforms: { tSrc: { value: null }, uCell: { value: new THREE.Vector2(1 / LUM_W, 1 / LUM_H) } },
    });
    this.adaptMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT, fragmentShader: ADAPT_FRAG, depthTest: false, depthWrite: false, toneMapped: false,
      defines: { LUM_W, LUM_H },
      uniforms: {
        tLum: { value: this.lumRT.texture }, tPrev: { value: null }, uDt: { value: 0 },
        uSpeedUp: { value: 1.1 }, uSpeedDown: { value: 2.2 }, uKey: { value: 0.2 },
        uMinEV: { value: -2.5 }, uMaxEV: { value: 2.5 }, uReset: { value: 1 }, uManualEV: { value: -100 },
      },
    });
    this.quad = new FullScreenQuad(this.lumMat);
  }

  get texture() { return this.rts[this.idx].texture; }

  /** settings: { key, minEV, maxEV, speedUp, speedDown, manualEV|null } */
  update(renderer, sceneTex, dt, s) {
    const u = this.adaptMat.uniforms;
    u.uKey.value = s.key; u.uMinEV.value = s.minEV; u.uMaxEV.value = s.maxEV;
    u.uSpeedUp.value = s.speedUp; u.uSpeedDown.value = s.speedDown;
    u.uManualEV.value = s.manualEV ?? -100;
    this.lumMat.uniforms.tSrc.value = sceneTex;
    this.quad.material = this.lumMat;
    renderer.setRenderTarget(this.lumRT);
    this.quad.render(renderer);
    const prev = this.rts[this.idx];
    this.idx ^= 1;
    u.tPrev.value = prev.texture; u.uDt.value = dt; u.uReset.value = this.reset ? 1 : 0;
    this.reset = false;
    this.quad.material = this.adaptMat;
    renderer.setRenderTarget(this.rts[this.idx]);
    this.quad.render(renderer);
  }

  dispose() {
    this.lumRT.dispose(); this.rts.forEach((r) => r.dispose());
    this.lumMat.dispose(); this.adaptMat.dispose(); this.quad.dispose();
  }
}

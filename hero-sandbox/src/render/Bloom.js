import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { FS_VERT, BLOOM_PREFILTER_FRAG, BLOOM_DOWN_FRAG, BLOOM_UP_FRAG } from './shaders.js';

/**
 * Cheap HDR mip-chain bloom (dual-filter down, tent up, additive into the larger mip).
 * No extra up-chain targets: the result accumulates into mips[0] (half the internal resolution).
 * Cost: 1 prefilter + (levels-1) down + (levels-1) up passes, all at <= quarter-area resolution.
 */
export class Bloom {
  constructor(levels = 5) {
    this.levels = levels;
    this.mips = [];
    const mk = (frag, uniforms, blending = THREE.NoBlending) => {
      const m = new THREE.ShaderMaterial({ vertexShader: FS_VERT, fragmentShader: frag, uniforms, depthTest: false, depthWrite: false, toneMapped: false, blending });
      if (blending === THREE.CustomBlending) {
        m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneFactor; m.blendEquation = THREE.AddEquation;
      }
      return m;
    };
    this.prefilter = mk(BLOOM_PREFILTER_FRAG, {
      tSrc: { value: null }, tAdapt: { value: null }, uTexel: { value: new THREE.Vector2() },
      uThreshold: { value: 1.0 }, uKnee: { value: 0.5 }, uGrey: { value: 0.45 }, uClamp: { value: 40 }, uEVBias: { value: 0 },
    });
    this.down = mk(BLOOM_DOWN_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.up = mk(BLOOM_UP_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uRadius: { value: 1 }, uWeight: { value: 1 } }, THREE.CustomBlending);
    this.quad = new FullScreenQuad(this.prefilter);
    this.setLevels(levels);
  }

  setLevels(n) {
    for (const m of this.mips) m.dispose();
    this.levels = n;
    this.mips = [];
    for (let i = 0; i < n; i++) {
      this.mips.push(new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false }));
    }
    if (this._w) this.setSize(this._w, this._h);
  }

  /** w,h = internal (scene) resolution. */
  setSize(w, h) {
    this._w = w; this._h = h;
    let mw = w, mh = h;
    for (const m of this.mips) {
      mw = Math.max(1, Math.ceil(mw / 2)); mh = Math.max(1, Math.ceil(mh / 2));
      m.setSize(mw, mh);
    }
  }

  get texture() { return this.mips[0].texture; }

  /** @param src scene HDR texture  @param adapt 1x1 exposure texture */
  render(renderer, src, srcW, srcH, adapt) {
    const q = this.quad;
    const p = this.prefilter.uniforms;
    p.tSrc.value = src; p.tAdapt.value = adapt; p.uTexel.value.set(1 / srcW, 1 / srcH);
    q.material = this.prefilter;
    renderer.setRenderTarget(this.mips[0]);
    q.render(renderer);
    q.material = this.down;
    for (let i = 1; i < this.levels; i++) {
      const s = this.mips[i - 1];
      this.down.uniforms.tSrc.value = s.texture;
      this.down.uniforms.uTexel.value.set(1 / s.width, 1 / s.height);
      renderer.setRenderTarget(this.mips[i]);
      q.render(renderer);
    }
    q.material = this.up;
    for (let i = this.levels - 1; i > 0; i--) {
      const s = this.mips[i];
      this.up.uniforms.tSrc.value = s.texture;
      this.up.uniforms.uTexel.value.set(1 / s.width, 1 / s.height);
      renderer.setRenderTarget(this.mips[i - 1]); // additive onto the larger mip (autoClear is off)
      q.render(renderer);
    }
  }

  dispose() {
    for (const m of this.mips) m.dispose();
    this.prefilter.dispose(); this.down.dispose(); this.up.dispose(); this.quad.dispose();
  }
}

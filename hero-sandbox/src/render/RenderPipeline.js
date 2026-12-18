/**
 * STUB — owned by the Rendering agent (wave 2).
 * Contract:
 *   new RenderPipeline(game); pipeline.init()   (after world is built)
 *   pipeline.render(dt)                           replaces renderer.render(scene, camera)
 *   pipeline.resize(w, h)
 *   pipeline.setQuality('low'|'medium'|'high')
 *   pipeline.hitFlash(intensity) / pipeline.chromaticPulse(amount)   game-feel hooks for powers
 */
export class RenderPipeline {
  constructor(game) { this.game = game; }
  init() {}
  render(_dt) { this.game.renderer.render(this.game.scene, this.game.camera); }
  resize(_w, _h) {}
  setQuality(_q) {}
  hitFlash(_i) {}
  chromaticPulse(_a) {}
}

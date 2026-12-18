/**
 * STUB — owned by the UI/Audio agent. Procedural WebAudio (no asset files).
 * Contract:
 *   audio.unlock()                              call on first user gesture
 *   audio.play(name, { position?, volume?, pitch? })   one-shot
 *   audio.loop(name, opts) -> { setVolume(v), setPitch(p), stop() }
 *   audio.update(dt)                            listener follows camera
 * Sound names (powers & systems may use these): punch, smash, explosion, crumble, glass, whoosh, sonic_boom,
 *   beam (loop), freeze (loop), zap, thruster (loop), missile, repulsor, roar, land_heavy, wind (loop), ui_click, ui_select
 */
export class AudioSystem {
  constructor(game) { this.game = game; }
  unlock() {}
  play(_name, _opts) {}
  loop(_name, _opts) { return { setVolume() {}, setPitch() {}, stop() {} }; }
  update(_dt) {}
}

/**
 * STUB — owned by the Building Surfaces agent (Team 2).
 * Wet streets (reads game.weather.wet), scorch / crater decals on the ground (listens to 'damage'),
 * and any per-frame surface material updates.
 * Contract:
 *   game.surfaces = new Surfaces(game); surfaces.init()   (after world + destruction + weather)
 *   surfaces.update(dt)                                   real-time dt, after weather.update
 */
export class Surfaces {
  constructor(game) {
    this.game = game;
  }
  init() {}
  update(_dt) {}
}

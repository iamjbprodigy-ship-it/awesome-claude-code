/**
 * STUB — owned by the Characters & Animation agent (Team 2).
 * Procedural secondary motion for whichever hero is active: lean into acceleration, banking in flight,
 * squash & stretch on jump/land, anticipation and follow-through, foot placement, cape cloth.
 * Contract:
 *   game.heroMotion = new HeroMotion(game)
 *   heroMotion.update(hero, dt)   real-time dt, called right after hero.update(dt) every frame
 *   heroMotion.reset(hero)        called on hero spawn/swap (via 'hero:spawned')
 * Reads hero.model / hero.velocity / hero.grounded / hero.flying etc. Must never move the physics body.
 */
export class HeroMotion {
  constructor(game) {
    this.game = game;
    game.events.on('hero:spawned', ({ hero }) => this.reset(hero));
  }
  reset(_hero) {}
  update(_hero, _dt) {}
}

/**
 * Base class for a hero power set. One subclass per archetype lives in src/powers/<Name>.js.
 *
 * Lifecycle:  constructor(game, hero) -> hero calls buildModel() once -> update(dt) every frame -> dispose()
 *
 * Abilities: exactly 4 entries, mapped to input buttons a1..a4 (a1 = primary attack, a4 = ultimate).
 *   { id, label, icon, cooldown (s), energy (cost), hold?: boolean,
 *     onPress(), onHold(dt), onRelease() }
 * Hero handles cooldown + energy bookkeeping and exposes hero.abilityState[i] = {cooldownLeft, active} to the UI.
 *
 * Damage: ALWAYS go through game.damage(...) / game.damageRay(...) so destruction, NPCs, props and audio all react.
 */
export class PowerSet {
  static id = 'base';
  static displayName = 'Base';
  static tagline = '';
  static description = '';
  static color = '#ffffff';
  /** UI stat bars, 1-5 */
  static ratings = { strength: 3, speed: 3, durability: 3, range: 3 };

  constructor(game, hero) {
    this.game = game;
    this.hero = hero;
    this.abilities = [];
  }

  /** Movement & body stats consumed by Hero. */
  get stats() {
    return {
      maxHealth: 1000,
      maxEnergy: 100,
      energyRegen: 15, // per second
      walkSpeed: 6,
      sprintSpeed: 14,
      jumpSpeed: 9,
      gravityScale: 2.2, // multiplier on real gravity for snappy jumps
      canFly: false,
      flySpeed: 0,
      flyBoostSpeed: 0,
      airControl: 0.5,
      mass: 90, // kg; used for impulses on props/debris when colliding
      scale: 1, // visual & capsule scale
      damageResist: 0, // 0..1 fraction of incoming damage ignored
      fallDamage: true,
      landingImpactThreshold: 25, // m/s vertical speed that triggers a ground impact crater
    };
  }

  /** @returns {import('../player/HeroModel.js').HeroModel} */
  buildModel() {
    return null; // Hero falls back to default HeroModel
  }

  update(_dt) {}

  /** Called when hero lands; impactSpeed is downward speed in m/s. */
  onLand(_impactSpeed) {}

  /** Called when hero takes damage; return modified amount. */
  onDamaged(amount, _source) {
    return amount;
  }

  dispose() {}
}

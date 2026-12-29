/**
 * Destruction tuning tables. Units: metres, kg, seconds. "power" is the game damage scale
 * (100 strong punch · 1 000 car crash · 5 000 tank shell · 50 000 city-block smash).
 */

/** Joules per unit of game "power" (a 1 500 kg car at ~15 m/s ≈ 170 kJ ≈ 1 000 power). */
export const JOULES_PER_POWER = 170;

/**
 * Building materials.
 *  strength   hit points of one ~3.5 m cell (power that must reach it to break it)
 *  density    real density of broken chunks (kg/m³)
 *  bulk       average density of a building volume (mostly air: slabs + walls), used for collapse chunks
 *  minSupport fraction of a floor's footprint that must stay intact to hold the floors above
 *  glass      how glassy the facade is (glass particles per broken facade cell)
 */
export const MATERIALS = {
  glass: { strength: 260, density: 2500, bulk: 320, minSupport: 0.42, friction: 0.55, restitution: 0.05, glass: 1, color: 0x8fb3c9, debris: 0x9aa1a6 },
  brick: { strength: 420, density: 1900, bulk: 480, minSupport: 0.4, friction: 0.8, restitution: 0.04, glass: 0.25, color: 0xa65a42, debris: 0x9b5a45 },
  concrete: { strength: 700, density: 2400, bulk: 450, minSupport: 0.34, friction: 0.8, restitution: 0.04, glass: 0.35, color: 0xb8b2a6, debris: 0x9c9890 },
  industrial: { strength: 1100, density: 3000, bulk: 300, minSupport: 0.28, friction: 0.7, restitution: 0.06, glass: 0.15, color: 0x8c8f8a, debris: 0x7d7f7c },
};

/**
 * Damage kind response.
 *  mult      multiplier on power vs material strength
 *  radius    multiplier on damage radius
 *  debris    multiplier on debris chunks spawned
 *  speed     multiplier on debris ejection speed
 */
export const KINDS = {
  blunt: { mult: 1, radius: 1, debris: 1, speed: 1 },
  impact: { mult: 1, radius: 1, debris: 1.1, speed: 1 },
  explosive: { mult: 1.1, radius: 1.15, debris: 1.2, speed: 1.8, scorch: 0.35 },
  energy: { mult: 1.3, radius: 0.85, debris: 0.4, speed: 0.35, scorch: 0.25, glow: 0xffaa55 },
  fire: { mult: 0.35, radius: 1, debris: 0.5, speed: 0.6, scorch: 1 },
  ice: { mult: 0.3, radius: 1, debris: 0.6, speed: 0.6, ice: 1 },
  electric: { mult: 0.25, radius: 1, debris: 0.5, speed: 0.6, scorch: 0.4 },
};
export const kindOf = (k) => KINDS[k] ?? KINDS.blunt;

/** Per-quality budgets. */
export const BUDGET = {
  low: { debris: 120, bigChunks: 24, rubble: 700, maxAge: 9, chunksPerCell: 1, props: 0.55, glass: 0.5, shadows: false, reliefFloors: 2, facadeExtras: false, aircons: 0 },
  medium: { debris: 250, bigChunks: 44, rubble: 1400, maxAge: 14, chunksPerCell: 2, props: 0.8, glass: 0.8, shadows: true, reliefFloors: 999, facadeExtras: true, aircons: 500 },
  high: { debris: 450, bigChunks: 70, rubble: 2600, maxAge: 22, chunksPerCell: 3, props: 1, glass: 1, shadows: true, reliefFloors: 999, facadeExtras: true, aircons: 900 },
};

/** Default facade colours per style (descriptor.color overrides). */
export const STYLE_COLORS = { glass: 0x8fb3c9, brick: 0xa65a42, concrete: 0xb8b2a6, industrial: 0x8c8f8a };
export const STYLES = ['glass', 'concrete', 'brick', 'industrial'];

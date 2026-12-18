/**
 * XP / level / score + the city "Chaos" meter.
 *   game.xp, game.level, game.score, game.chaos (0..100), game.heroStats {defeated, rescued, missions, civiliansHurt, carsWrecked}
 *   progress.addXP(n, reason)
 *   progress.xpToNext()  XP needed for the next level
 *   progress.addChaos(n)
 * Events: 'progress:xp' {xp, level, gained}, 'progress:levelup' {level}, 'chaos:changed' {chaos}
 */
export class Progression {
  constructor(game) {
    this.game = game;
    game.xp ??= 0;
    game.level ??= 1;
    game.score ??= 0;
    game.chaos ??= 0;
    game.heroStats = { defeated: 0, rescued: 0, missions: 0, civiliansHurt: 0, carsWrecked: 0, buildingsDestroyed: 0 };
    this.pendingXP = 0;
    this.pendingT = 0;
    this.lastChaosT = 0;
    this.chaosWarn = 0;
    this.lastDestroyed = 0;
    this.collapseEvents = 0;
    this.damagedT = 0;
    const ev = game.events;
    ev.on('npc:killed', ({ npc, byHero, xp }) => {
      if (!byHero) return;
      game.heroStats.defeated++;
      this.pendingXP += xp ?? 10;
      game.score += (xp ?? 10) * 10;
      if (npc?.kind === 'boss') this.flushXP('Colossus defeated');
    });
    ev.on('npc:knocked', ({ npc, ko, byHero }) => {
      if (!byHero || npc?.kind !== 'civilian') return;
      game.heroStats.civiliansHurt++;
      this.addChaos(ko ? 3 : 1.2);
    });
    ev.on('npc:carWrecked', ({ byHero }) => {
      if (!byHero) return;
      game.heroStats.carsWrecked++;
      this.addChaos(1.5);
    });
    ev.on('building:collapsed', () => {
      this.collapseEvents++;
      game.heroStats.buildingsDestroyed++;
      this.addChaos(7);
    });
    ev.on('building:damaged', () => {
      if (game.time - this.damagedT > 0.5) {
        this.damagedT = game.time;
        this.addChaos(0.3);
      }
    });
  }

  xpToNext(level = this.game.level) {
    return 200 + (level - 1) * 175;
  }

  /** XP multiplier from chaos: heroes who wreck the city earn less. */
  get multiplier() {
    return Math.max(0.4, 1 - this.game.chaos / 160);
  }

  addXP(n, reason) {
    const g = this.game;
    const gained = Math.round(n * this.multiplier);
    if (gained <= 0) return 0;
    g.xp += gained;
    g.score += gained * 10;
    if (reason) g.ui?.toast?.(`+${gained} XP · ${reason}`);
    while (g.xp >= this.xpToNext()) {
      g.xp -= this.xpToNext();
      g.level++;
      g.ui?.toast?.(`LEVEL UP! Level ${g.level}`);
      g.audio?.play?.('ui_select', { volume: 0.8 });
      g.events.emit('progress:levelup', { level: g.level });
      // a small reward: full heal
      g.hero?.heal?.(g.hero.stats?.maxHealth ?? 1000);
    }
    g.events.emit('progress:xp', { xp: g.xp, level: g.level, gained });
    return gained;
  }

  flushXP(reason = 'Enemies defeated') {
    if (this.pendingXP > 0) this.addXP(this.pendingXP, reason);
    this.pendingXP = 0;
  }

  addChaos(n) {
    const g = this.game;
    const before = g.chaos;
    g.chaos = Math.min(100, g.chaos + n);
    this.lastChaosT = g.time;
    if (before < 40 && g.chaos >= 40 && this.chaosWarn < 1) {
      this.chaosWarn = 1;
      g.ui?.toast?.('City damage rising — watch the collateral!');
    } else if (before < 75 && g.chaos >= 75 && this.chaosWarn < 2) {
      this.chaosWarn = 2;
      g.ui?.toast?.('CHAOS CRITICAL — public trust falling, XP reduced');
    }
    g.events.emit('chaos:changed', { chaos: g.chaos });
  }

  update(dt) {
    const g = this.game;
    // batch kill XP into a single toast
    if (this.pendingXP > 0) {
      this.pendingT += dt;
      if (this.pendingT > 1.2) {
        this.pendingT = 0;
        this.flushXP();
      }
    }
    // fallback if Destruction doesn't emit building:collapsed
    const destroyed = g.destruction?.stats?.destroyedBuildings ?? 0;
    if (destroyed > this.lastDestroyed) {
      const extra = destroyed - this.lastDestroyed - Math.max(0, this.collapseEvents);
      if (extra > 0) this.addChaos(7 * extra);
      this.lastDestroyed = destroyed;
      this.collapseEvents = 0;
    }
    // slow recovery when calm
    if (g.chaos > 0 && g.time - this.lastChaosT > 6) {
      const before = g.chaos;
      g.chaos = Math.max(0, g.chaos - dt * 0.6);
      if (g.chaos < 30) this.chaosWarn = 0;
      if ((before | 0) !== (g.chaos | 0)) g.events.emit('chaos:changed', { chaos: g.chaos });
    }
  }
}

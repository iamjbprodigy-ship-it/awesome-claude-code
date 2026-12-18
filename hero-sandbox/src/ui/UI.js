/**
 * STUB — owned by the UI/Audio agent.
 * Contract:
 *   ui.init()            build DOM inside #ui: title/character select, HUD, touch controls, pause menu
 *   ui.update(dt)        refresh HUD (health, energy, ability cooldowns from game.hero.abilityState)
 *   ui.togglePause()
 * Must call game.selectHero(id) from the character select. Hero list: game.powerSets (static id, displayName,
 * tagline, description, color, ratings).
 */
export class UI {
  constructor(game) {
    this.game = game;
    this.root = document.getElementById('ui');
  }
  init() {
    const sel = document.createElement('div');
    sel.style.cssText = 'position:absolute;inset:0;display:flex;gap:12px;align-items:center;justify-content:center;background:#0008';
    for (const P of this.game.powerSets) {
      const b = document.createElement('button');
      b.textContent = P.displayName;
      b.dataset.hero = P.id;
      b.style.cssText = `font-size:20px;padding:16px 24px;background:${P.color};color:#fff;border:0;border-radius:8px`;
      b.onclick = () => { this.game.selectHero(P.id); sel.remove(); };
      sel.appendChild(b);
    }
    this.root.appendChild(sel);
  }
  update(_dt) {}
  togglePause() { this.game.paused = !this.game.paused; }
}

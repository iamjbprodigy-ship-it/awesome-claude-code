/**
 * Brief world freeze on heavy impacts. Always restores game.timeScale:
 *  - update(realDt) counts down (hero updates in real time),
 *  - a setTimeout fallback restores even if the hero stops updating (death, swap, pause),
 *  - dispose() restores immediately.
 */
export class HitStop {
  constructor(game) {
    this.game = game;
    this.active = false;
    this.left = 0;
    this.saved = 1;
    this.timer = null;
  }

  trigger(duration = 0.06, scale = 0.05) {
    const g = this.game;
    if (!this.active) {
      this.saved = g.timeScale;
      this.active = true;
      this.left = 0;
    }
    this.left = Math.max(this.left, duration);
    g.timeScale = Math.min(this.saved, scale);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.restore(), duration * 1000 + 250);
  }

  update(dt) {
    if (!this.active) return;
    this.left -= dt;
    if (this.left <= 0) this.restore();
  }

  restore() {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.game.timeScale = this.saved;
  }

  dispose() {
    this.restore();
  }
}

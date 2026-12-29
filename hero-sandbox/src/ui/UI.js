import { injectStyles } from './styles.js';
import { loadSettings, saveSettings } from './settings.js';
import { HUD } from './HUD.js';
import { TouchControls } from './TouchControls.js';
import { SelectScreen, PauseMenu, DeathScreen } from './screens.js';

/**
 * UI root (owned by the UI/Audio agent). Builds everything inside #ui.
 *
 * Public API (safe to call from any system):
 *   ui.init()                         build DOM (Game calls this)
 *   ui.update(dt)                     per-frame HUD/touch refresh (Game calls this)
 *   ui.togglePause(force?)            open/close pause menu (Esc / pause button)
 *   ui.setObjective(text|null, { title?, progress? 0..1, color? })   mission panel (top-centre); null hides
 *   ui.setObjectiveProgress(p|null)   update just the progress bar
 *   ui.toast(text, { big?, color?, duration? ms })                   transient message; big = comic "KABOOM" style
 *   ui.haptic(ms | pattern)           navigator.vibrate if enabled in settings
 *   ui.openSelect() / ui.closeSelect()
 *   ui.revealTitle()                  play the title-screen entrance (main.js calls it after the splash fades)
 *   ui.settings                       { quality, sensitivity, invertY, volume, haptics, showFps, lastHero }
 *   ui.isTouch                        touch controls are shown
 *
 * DOM hooks used by tests: cards have [data-hero], the select screen has [data-hide-on-start],
 *   PLAY has [data-play], respawn has [data-respawn], touch buttons have [data-btn=a1|...].
 */
export class UI {
  constructor(game) {
    this.game = game;
    this.root = document.getElementById('ui');
    this.settings = loadSettings();
    this.safe = { l: 0, r: 0, t: 0, b: 0 };
    this._pauseFromTitle = false;
  }

  init() {
    injectStyles();
    const g = this.game;
    this.isTouch = !!g.input?.isTouch;
    this._measure();

    // z-order: touch surface (bottom) < HUD (pause button, panels) < select < pause < death
    if (this.isTouch) {
      this.touch = new TouchControls(this);
      this.touch.root.classList.add('hs-hidden');
      this.root.appendChild(this.touch.root);
    }
    this.hud = new HUD(this);
    this.root.appendChild(this.hud.root);
    this.select = new SelectScreen(this);
    this.root.appendChild(this.select.root);
    this.pause = new PauseMenu(this);
    this.root.appendChild(this.pause.root);
    this.death = new DeathScreen(this);
    this.root.appendChild(this.death.root);

    // invert-Y applies to touch and mouse: wrap the input setter once
    const input = g.input;
    const addLook = input.addLook.bind(input);
    input.addLook = (dx, dy) => addLook(dx, this.settings.invertY ? -dy : dy);
    this._baseSens = { touch: g.cameraRig?.touchSensitivity ?? 0.006, mouse: g.cameraRig?.sensitivity ?? 0.0035 };
    this.applySettings();

    const ev = g.events;
    ev.on('hero:spawned', ({ hero }) => this._onSpawn(hero));
    ev.on('hero:died', () => {
      this.touch?.releaseAll();
      clearTimeout(this._deathT);
      this._deathT = setTimeout(() => {
        if (this.game.hero && !this.game.hero.alive) {
          this.death.show(true);
          document.exitPointerLock?.();
        }
      }, 1400);
      this.haptic([60, 40, 120]);
    });

    addEventListener('resize', () => this._measure());
    screen.orientation?.addEventListener?.('change', () => setTimeout(() => this._measure(), 250));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.game.hero?.alive && !this.game.paused) this.openPause();
    });
    // phone turned upright mid-game: the rotate prompt covers the screen, so pause underneath it
    try {
      matchMedia('(orientation: portrait)').addEventListener?.('change', (e) => {
        if (e.matches && this.isTouch && this.game.hero?.alive && !this.game.paused) this.openPause();
      });
    } catch {
      /* old browsers */
    }
    g.events.on('quality:changed', () => {
      if (!this.pause.root.classList.contains('hs-hidden')) this.pause._syncQuality?.();
    });
    this._mobileGuards();
    this._registerSW();
  }

  // ------------------------------------------------------------ flow
  startHero(id) {
    this.game.selectHero(id);
  }

  _onSpawn(hero) {
    clearTimeout(this._deathT);
    this.select.show(false);
    this.death.show(false);
    this.pause.show(false);
    this.hud.show(true);
    this.hud.configure(hero);
    if (this.touch) {
      this.touch.releaseAll();
      this.touch.root.classList.remove('hs-hidden');
      this.touch.configure(hero);
    }
    this.game.paused = false;
    const P = hero.powerSet.constructor;
    this.settings.lastHero = P.id;
    this.save();
    this.toast(P.displayName, { big: true, color: P.color, duration: 1500 });
  }

  openSelect() {
    this.touch?.releaseAll();
    this.pause.show(false);
    this.death.show(false);
    if (this.game.hero) this.game.paused = true;
    this.hud.show(false);
    this.touch?.root.classList.add('hs-hidden');
    this.select.show(true, { canGoBack: !!this.game.hero?.alive });
    document.exitPointerLock?.();
  }

  revealTitle() {
    if (!this.select.root.classList.contains('hs-hidden')) this.select.reveal?.();
  }

  closeSelect() {
    if (!this.game.hero) return;
    this.select.show(false);
    this.hud.show(true);
    this.touch?.root.classList.remove('hs-hidden');
    this.game.paused = false;
  }

  togglePause(force) {
    if (!this.select.root.classList.contains('hs-hidden') && !this._pauseFromTitle) return;
    if (!this.death.root.classList.contains('hs-hidden')) return;
    const open = !this.pause.root.classList.contains('hs-hidden');
    const want = force ?? !open;
    if (want === open) return;
    if (want) this.openPause();
    else this.closePause();
  }

  openPause({ fromTitle = false } = {}) {
    this._pauseFromTitle = fromTitle;
    this.touch?.releaseAll();
    if (this.game.hero) this.game.paused = true;
    this.pause.show(true, { fromTitle });
    document.exitPointerLock?.();
  }

  closePause() {
    this.pause.show(false);
    if (this._pauseFromTitle) {
      this._pauseFromTitle = false;
      return;
    }
    if (this.game.hero) this.game.paused = false;
  }

  respawn() {
    const g = this.game;
    const id = g.hero?.powerSet.constructor.id ?? this.settings.lastHero;
    // respawn at the city spawn point rather than where we fell (selectHero keeps the old hero's position)
    if (g.hero && g.world?.spawnPoint) g.hero.position.copy(g.world.spawnPoint);
    this.death.show(false);
    g.selectHero(id);
  }

  // ------------------------------------------------------------ public helpers
  setObjective(text, opts) {
    this.hud?.setObjective(text, opts);
  }
  setObjectiveProgress(p) {
    this.hud?.setObjectiveProgress(p);
  }
  toast(text, opts) {
    return this.hud?.toast(text, opts);
  }
  haptic(pattern) {
    if (!this.settings.haptics) return;
    try {
      navigator.vibrate?.(pattern);
    } catch {
      /* not allowed */
    }
  }
  click() {
    this.game.audio?.play('ui_click', { volume: 0.5 });
  }

  applySettings() {
    const s = this.settings;
    const rig = this.game.cameraRig;
    if (rig && this._baseSens) {
      rig.touchSensitivity = this._baseSens.touch * s.sensitivity;
      rig.sensitivity = this._baseSens.mouse * s.sensitivity;
    }
    this.game.audio?.setVolume?.(s.volume);
  }
  save() {
    saveSettings(this.settings);
  }

  async toggleFullscreen() {
    const d = document;
    const el = d.documentElement;
    try {
      if (d.fullscreenElement || d.webkitFullscreenElement) {
        await (d.exitFullscreen?.() ?? d.webkitExitFullscreen?.());
        return;
      }
      await (el.requestFullscreen?.({ navigationUI: 'hide' }) ?? el.webkitRequestFullscreen?.());
    } catch {
      this.toast('Fullscreen not available — use "Add to Home Screen"');
    }
    try {
      await screen.orientation?.lock?.('landscape');
    } catch {
      /* iOS / desktop: not supported */
    }
  }

  // ------------------------------------------------------------ per-frame
  update(dt) {
    this.touch?.update(dt);
    this.hud?.update(dt);
  }

  // ------------------------------------------------------------ internals
  _measure() {
    const u = Math.max(0.8, Math.min(1.5, Math.min(innerHeight / 390, innerWidth / 844)));
    this.root.style.setProperty('--u', u.toFixed(3));
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    this.safe = { t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0, b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0 };
    probe.remove();
    this.touch?.layout();
  }

  _mobileGuards() {
    const stop = (e) => e.preventDefault();
    // iOS Safari: pinch-zoom, double-tap zoom, rubber-band scroll, long-press callout
    document.addEventListener('gesturestart', stop, { passive: false });
    document.addEventListener('gesturechange', stop, { passive: false });
    document.addEventListener('dblclick', stop, { passive: false });
    document.addEventListener('contextmenu', stop);
    document.addEventListener('touchmove', (e) => {
      if (e.target.closest?.('.hs-panel') && e.touches.length === 1) return; // let settings panel scroll
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
  }

  _registerSW() {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator) || location.protocol === 'file:') return;
    const reg = () => navigator.serviceWorker.register('./sw.js').catch(() => {});
    if (document.readyState === 'complete') reg();
    else addEventListener('load', reg, { once: true });
  }
}

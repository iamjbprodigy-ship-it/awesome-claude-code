import * as THREE from 'three';
import { loadSettings, saveSettings } from '../ui/settings.js';

/**
 * Perf — frame timing, auto quality, distance LOD and static-matrix freezing.
 *
 * ── How to wire it into Game.js (lead) ─────────────────────────────────────────────────────────────
 *   import { Perf, freezeStatic } from './Perf.js';
 *
 *   // init(), as the LAST lines (after renderPipeline.init() and the resize() call):
 *   this.perf = new Perf(this);
 *   freezeStatic(this.scene);            // freezes matrices of objects tagged userData.static = true
 *   this.perf.lod.scan(this.scene);      // registers objects tagged userData.lod (also auto-rescans every 3 s)
 *
 *   // frame(), as the LAST line (after this.renderPipeline.render(dt)):
 *   this.perf.update(dt);
 *
 *   (main.js installs exactly this as a fallback if game.perf is still missing after init(); once Game.js
 *    creates this.perf in init(), the fallback is skipped automatically.)
 *
 * ── Tags other systems can put on objects ─────────────────────────────────────────────────────────
 *   obj.userData.static = true      never moves -> freezeStatic() sets matrixAutoUpdate=false on it + subtree.
 *                                   Before moving/detaching such an object call unfreeze(obj) (e.g. Destruction
 *                                   turning a building piece into a dynamic body).
 *   obj.userData.lod = { far: 300 } hidden beyond `far` metres (scaled by quality: low .6, medium .8, high 1).
 *        { far, minPx: 2 }          also hidden when its bounding sphere is < minPx pixels tall on screen.
 *        { levels: [{ object: childHi, distance: 0 }, { object: childLo, distance: 80 }] }
 *                                   shows exactly one child by distance (cheap manual LOD switch).
 *        { radius: 4 }              optional bounding radius (otherwise computed once from geometry/Box3).
 *   LOD only toggles .visible on objects it hid itself, so pooling/other systems that hide objects keep control.
 *
 * ── Public fields ─────────────────────────────────────────────────────────────────────────────────
 *   perf.fps, perf.frameMs (smoothed real frame time), perf.budgetMs (16.7 high/medium, 33.3 low),
 *   perf.drawCalls, perf.triangles (last frame, as RenderPipeline leaves them in renderer.info), perf.quality,
 *   perf.autoQuality (bool), perf.overBudget (0..1 how long we've been over), perf.lod (LODManager)
 * Events: 'quality:changed' { quality, from, auto }
 */
const BUDGET = { high: 1000 / 60, medium: 1000 / 60, low: 1000 / 30 };
const DOWN = { high: 'medium', medium: 'low' };
const PIXEL_CAP = { high: 2, medium: 1.5, low: 1 };
const LOD_SCALE = { high: 1, medium: 0.8, low: 0.6 };

const OVER_FACTOR = 1.3; // "well over budget": smoothed frame time > 1.3x budget (~46 fps on a 60 fps target)
const OVER_SECONDS = 5; // ...for this long, continuously
const WARMUP = 4; // seconds ignored after start / hero spawn / resume (shader compiles, streaming)

export class Perf {
  constructor(game) {
    this.game = game;
    this.fps = 60;
    this.frameMs = 1000 / 60;
    this.rawMs = this.frameMs;
    this.budgetMs = BUDGET[game.quality] ?? BUDGET.high;
    this.drawCalls = 0;
    this.triangles = 0;
    this.overBudget = 0;
    this.steppedDown = false;
    this._last = 0;
    this._warm = WARMUP;
    this._over = 0;
    const s = game.ui?.settings ?? loadSettings();
    // never auto-adjust inside headless test DOMs (frame times there are simulation cost, not GPU)
    this.autoQuality = s.autoQuality !== false && !/jsdom/i.test(globalThis.navigator?.userAgent ?? '');
    this.lod = new LODManager(game);

    game.events?.on('hero:spawned', () => this.rewarm());
  }

  get quality() {
    return this.game.quality;
  }

  /** Ignore the next few seconds (call after hitches you caused on purpose, e.g. a big scene change). */
  rewarm(seconds = WARMUP) {
    this._warm = Math.max(this._warm, seconds);
    this._over = 0;
  }

  update(_dt) {
    const g = this.game;
    const now = performance.now();
    const ms = this._last ? now - this._last : this.rawMs;
    this._last = now;

    // RenderPipeline resets renderer.info once per frame (autoReset=false), so at frame end it holds the whole
    // frame, every pass included. With autoReset=true it holds the last render() call only.
    const r = g.renderer?.info?.render;
    if (r) {
      this.drawCalls = r.calls;
      this.triangles = r.triangles;
    }

    // long gaps = tab hidden / paused / debugger: not a performance signal
    if (ms > 250 || g.paused || (typeof document !== 'undefined' && document.hidden)) {
      this._warm = Math.max(this._warm, 1);
      this._over = 0;
      return;
    }
    this.rawMs = ms;
    this.frameMs += (ms - this.frameMs) * 0.06;
    this.fps = 1000 / Math.max(1, this.frameMs);
    this.budgetMs = BUDGET[g.quality] ?? BUDGET.high;

    const sec = ms / 1000;
    if (this._warm > 0) this._warm -= sec;
    else if (this.autoQuality && !this.steppedDown && DOWN[g.quality]) {
      // let RenderPipeline's dynamic resolution try first; only count while it has nothing left to give
      if (this.frameMs > this.budgetMs * OVER_FACTOR && this._dynResExhausted()) this._over += sec;
      else this._over = Math.max(0, this._over - sec * 2);
      this.overBudget = Math.min(1, this._over / OVER_SECONDS);
      if (this._over >= OVER_SECONDS) this.stepDown();
    }

    if (this.lod.entries.length || this.lod.autoScan) this.lod.update(sec);
  }

  _dynResExhausted() {
    const rp = this.game.renderPipeline;
    if (!rp?.dynamicResolution || typeof rp.scaleIndex !== 'number') return true;
    return rp.scaleIndex >= (rp.scaleSteps?.length ?? 4) - 1;
  }

  /** Lower quality one level at runtime and remember it. Returns the new level (or null if already lowest). */
  stepDown() {
    const g = this.game;
    const from = g.quality;
    const to = DOWN[from];
    this._over = 0;
    this.overBudget = 0;
    if (!to) return null;
    this.steppedDown = true;
    this.setQuality(to, { auto: true });
    g.ui?.toast?.(`Graphics set to ${to[0].toUpperCase() + to.slice(1)} for smoother play`, { duration: 3200 });
    return to;
  }

  /** Apply a quality level without a reload: pixel ratio, render pipeline, LOD distances; persists it. */
  setQuality(q, { auto = false, persist = true } = {}) {
    const g = this.game;
    const from = g.quality;
    if (!BUDGET[q] || q === from) return;
    g.quality = q;
    this.budgetMs = BUDGET[q];
    const r = g.renderer;
    const rp = g.renderPipeline;
    const pr = Math.min(globalThis.devicePixelRatio || 1, PIXEL_CAP[q]);
    r?.setPixelRatio?.(pr);
    // RenderPipeline restores renderer/composer pixel ratio to its basePixelRatio inside setQuality()
    if (rp && typeof rp.basePixelRatio === 'number') rp.basePixelRatio = pr;
    try {
      rp?.setQuality?.(q);
    } catch (e) {
      console.warn('renderPipeline.setQuality failed', e);
    }
    g.resize?.();
    if (persist) {
      const ui = g.ui;
      const s = ui?.settings ?? loadSettings();
      s.quality = q;
      if (ui?.save) ui.save();
      else saveSettings(s);
    }
    try {
      // keep ?q= (read by Game at boot) in step, so a reload doesn't resurrect the old level
      const u = new URL(location.href);
      if (u.searchParams.has('q')) {
        u.searchParams.set('q', q);
        history.replaceState(history.state, '', u);
      }
    } catch {
      /* no location/history (tests) */
    }
    this.rewarm(3);
    g.events?.emit('quality:changed', { quality: q, from, auto });
  }
}

// ------------------------------------------------------------------------------------------------
// LOD
// ------------------------------------------------------------------------------------------------
const _box = new THREE.Box3();
const _sph = new THREE.Sphere();
const _cam = new THREE.Vector3();

/** Bounding radius in world units, computed once. */
function lodRadius(o) {
  const spec = o.userData.lod;
  if (spec.radius != null) return spec.radius;
  let r = 0;
  if (o.geometry) {
    if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
    const e = o.matrixWorld.elements; // max axis scale of the world matrix
    const k = Math.sqrt(Math.max(e[0] * e[0] + e[1] * e[1] + e[2] * e[2], e[4] * e[4] + e[5] * e[5] + e[6] * e[6], e[8] * e[8] + e[9] * e[9] + e[10] * e[10]));
    r = (o.geometry.boundingSphere?.radius ?? 1) * k;
  } else {
    _box.setFromObject(o);
    r = _box.isEmpty() ? 1 : _box.getBoundingSphere(_sph).radius;
  }
  spec.radius = r;
  return r;
}

/**
 * Apply LOD rules to one tagged object.
 * @param camPos  camera world position
 * @param k       quality distance scale
 * @param pxPerM  screen pixels per metre at 1 m distance (viewportHeight / (2 tan(fov/2)))
 */
export function lodObject(o, camPos, k, pxPerM) {
  const spec = o.userData.lod;
  if (!spec) return;
  const e = o.matrixWorld.elements;
  const dx = e[12] - camPos.x;
  const dy = e[13] - camPos.y;
  const dz = e[14] - camPos.z;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);

  if (spec.levels?.length) {
    let pick = 0;
    for (let i = 0; i < spec.levels.length; i++) if (d >= (spec.levels[i].distance ?? 0) * k) pick = i;
    for (let i = 0; i < spec.levels.length; i++) {
      const lv = spec.levels[i].object;
      if (lv) lv.visible = i === pick;
    }
  }

  let hide = false;
  const was = !!o.userData._lodHidden;
  const hyst = was ? 0.95 : 1.05; // hide a little past the limit, show a little inside it: no flicker at the edge
  if (spec.far != null && d > spec.far * k * hyst) hide = true;
  if (!hide && spec.minPx && d > 1) {
    const px = ((lodRadius(o) * 2) / d) * pxPerM;
    if (px < spec.minPx * (was ? 1.15 : 1)) hide = true;
  }

  if (hide && !was) {
    if (!o.visible) return; // someone else hid it — not ours to manage
    o.visible = false;
    o.userData._lodHidden = true;
  } else if (!hide && was) {
    o.visible = true;
    o.userData._lodHidden = false;
  }
}

function pixelsPerMetre(camera) {
  const h = globalThis.innerHeight || 720;
  const fov = camera?.isPerspectiveCamera ? camera.fov : 60;
  return h / (2 * Math.tan(THREE.MathUtils.degToRad(fov) / 2));
}

/** One full pass over a scene (simple / occasional use). The Perf LODManager does the same incrementally. */
export function applyLOD(scene, camera, quality = 'high') {
  if (!scene || !camera) return;
  camera.getWorldPosition(_cam);
  const k = LOD_SCALE[quality] ?? 1;
  const ppm = pixelsPerMetre(camera);
  scene.traverse((o) => {
    if (o.userData.lod) lodObject(o, _cam, k, ppm);
  });
}

export class LODManager {
  constructor(game) {
    this.game = game;
    this.entries = [];
    this.cursor = 0;
    this.perFrame = 300; // objects checked per frame (round-robin)
    this.autoScan = true;
    this.scanEvery = 3; // seconds
    this._scanT = 0;
  }

  /** Register every object under root tagged userData.lod (idempotent). */
  scan(root = this.game.scene) {
    if (!root) return 0;
    let n = 0;
    root.traverse((o) => {
      if (o.userData.lod && !o.userData._lodReg) {
        o.userData._lodReg = true;
        this.entries.push(o);
        n++;
      }
    });
    return n;
  }

  register(o) {
    if (o?.userData?.lod && !o.userData._lodReg) {
      o.userData._lodReg = true;
      this.entries.push(o);
    }
  }

  update(sec = 1 / 60) {
    const g = this.game;
    if (this.autoScan) {
      this._scanT -= sec;
      if (this._scanT <= 0) {
        this._scanT = this.scanEvery;
        this._prune();
        this.scan(g.scene);
      }
    }
    const list = this.entries;
    if (!list.length || !g.camera) return;
    g.camera.getWorldPosition(_cam);
    const k = LOD_SCALE[g.quality] ?? 1;
    const ppm = pixelsPerMetre(g.camera);
    const n = Math.min(this.perFrame, list.length);
    for (let i = 0; i < n; i++) {
      if (this.cursor >= list.length) this.cursor = 0;
      lodObject(list[this.cursor++], _cam, k, ppm);
    }
  }

  _prune() {
    const list = this.entries;
    let w = 0;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      let attached = false;
      for (let p = o; p; p = p.parent) if (p.isScene) { attached = true; break; }
      if (attached && o.userData.lod) list[w++] = o;
      else o.userData._lodReg = false;
    }
    list.length = w;
    if (this.cursor >= w) this.cursor = 0;
  }
}

// ------------------------------------------------------------------------------------------------
// Static freezing
// ------------------------------------------------------------------------------------------------
/**
 * Freeze matrices of objects tagged userData.static (and their subtree): matrixAutoUpdate = false after one
 * final updateMatrix(). three then skips composing and re-multiplying them every frame (world matrices are only
 * recomputed if a moving ancestor forces it). Returns the number of objects frozen.
 */
export function freezeStatic(root) {
  if (!root) return 0;
  let n = 0;
  const freeze = (o) => {
    o.traverse((c) => {
      if (c.isCamera || c.isLight || c.userData.dynamic) return;
      if (c.matrixAutoUpdate) {
        c.updateMatrix();
        c.matrixAutoUpdate = false;
        n++;
      }
    });
  };
  const visit = (o) => {
    if (o.userData.static) {
      freeze(o);
      return;
    }
    for (const c of o.children) visit(c);
  };
  visit(root);
  root.updateMatrixWorld(true);
  return n;
}

/** Undo freezeStatic for an object (call before moving it). */
export function unfreeze(obj) {
  obj?.traverse((c) => {
    c.matrixAutoUpdate = true;
  });
  if (obj?.userData) obj.userData.static = false;
}

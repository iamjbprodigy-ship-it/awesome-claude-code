import { icon } from './icons.js';

/**
 * In-game HUD: health / energy / optional extra meter, level + XP bar, speed (km/h, Mach), destruction counters,
 * optional perf overlay, crosshair, damage vignette, mission panel (title, task, distance + direction arrow,
 * time left) and toasts. All per-frame DOM writes are change-cached.
 */
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};

export class HUD {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    this.c = {}; // change cache
    this.vig = 0;
    const root = (this.root = el('div', 'hs-layer hs-hud hs-hidden'));

    this.vignette = root.appendChild(el('div', 'hs-vignette'));
    this.lowhp = root.appendChild(el('div', 'hs-lowhp'));
    root.appendChild(el('div', 'hs-cross'));

    const tl = root.appendChild(el('div', 'hs-tl'));
    this.pauseBtn = tl.appendChild(el('button', 'hs-pausebtn', icon('pause')));
    this.pauseBtn.setAttribute('aria-label', 'Pause');
    this.pauseBtn.addEventListener('click', () => ui.togglePause(true));
    const meters = tl.appendChild(el('div', 'hs-meters'));
    this.nameEl = meters.appendChild(el('div', 'hs-hero-name hs-display hs-ink'));
    this.hp = this._meter(meters, '', 'HP');
    this.en = this._meter(meters, 'e', 'EN');
    this.xm = this._meter(meters, 'x hs-hidden', '');
    const xp = (this.xpRow = meters.appendChild(el('div', 'hs-xp',
      `<span class="hs-lv">${icon('star')}<b>1</b></span><span class="hs-xpbar"><i></i></span><span class="hs-xpt"></span>`)));
    this.lvEl = xp.querySelector('.hs-lv b');
    this.xpFill = xp.querySelector('.hs-xpbar i');
    this.xpTxt = xp.querySelector('.hs-xpt');

    const tr = root.appendChild(el('div', 'hs-tr'));
    this.speedEl = tr.appendChild(el('div', 'hs-speed hs-display hs-ink', '0<small>KM/H</small>'));
    this.destEl = tr.appendChild(el('div', 'hs-stat', `${icon('building')}<b>0</b>${icon('debris')}<b>0</b>`));
    [this.bEl, this.dEl] = this.destEl.querySelectorAll('b');
    this.fpsEl = tr.appendChild(el('div', 'hs-fps hs-hidden'));

    const o = (this.objective = root.appendChild(el('div', 'hs-objective hs-hidden',
      `<div class="hs-obj-head"><span class="hs-obj-nav hs-hidden"><span class="hs-obj-arrow">${icon('arrow')}</span><b></b></span>` +
      `<h4 class="hs-display">OBJECTIVE</h4><span class="hs-obj-time hs-hidden">${icon('timer')}<b></b></span></div>` +
      '<div class="hs-obj-text"></div><div class="prog hs-hidden"><i></i></div>')));
    this.obj = {
      title: o.querySelector('h4'), text: o.querySelector('.hs-obj-text'), nav: o.querySelector('.hs-obj-nav'),
      arrow: o.querySelector('.hs-obj-arrow'), dist: o.querySelector('.hs-obj-nav b'), time: o.querySelector('.hs-obj-time'),
      timeTxt: o.querySelector('.hs-obj-time b'), bar: o.querySelector('.prog'),
    };
    this._plain = null; // last setObjective() call, shown when no mission is active
    this._mission = null;
    this._objT = 0;
    this.toasts = root.appendChild(el('div', 'hs-toasts'));

    this.kbhelp = root.appendChild(el('div', 'hs-kbhelp hs-hidden',
      '<kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move · <kbd>Mouse</kbd> look (click) · <kbd>Space</kbd> jump/up · <kbd>C</kbd> down<br>' +
      '<kbd>Shift</kbd> sprint/boost · <kbd>F</kbd> fly · <kbd>E</kbd> grab · <kbd>LMB</kbd>/<kbd>1</kbd> <kbd>RMB</kbd>/<kbd>2</kbd> <kbd>Q</kbd> <kbd>R</kbd> powers · <kbd>Esc</kbd> pause'));

    const ev = this.game.events;
    ev.on('hero:damaged', ({ amount } = {}) => {
      const h = this.game.hero;
      if (!h) return;
      const f = Math.min(1, 0.25 + (amount / h.stats.maxHealth) * 6);
      this.vig = Math.max(this.vig, f);
      if (f > 0.5) ui.haptic(Math.round(20 + f * 40));
    });
    ev.on('progress:levelup', () => this._flash(this.xpRow, 'lvup', 1600));
    ev.on('mission:completed', () => { this._flash(this.objective, 'win', 1400); ui.haptic([15, 40, 25]); });
    ev.on('mission:failed', () => this._flash(this.objective, 'fail', 1400));
  }

  _flash(node, cls, ms) {
    node.classList.remove(cls);
    void node.offsetWidth; // restart the CSS animation (rare event, not per frame)
    node.classList.add(cls);
    clearTimeout(node._fl);
    node._fl = setTimeout(() => node.classList.remove(cls), ms);
  }

  _meter(parent, cls, label) {
    const m = parent.appendChild(el('div', 'hs-meter ' + cls, `<b></b><i></i><span class="hs-meter-label">${label}</span>`));
    return { el: m, fill: m.querySelector('i'), lag: m.querySelector('b'), label: m.querySelector('span') };
  }

  show(v) {
    this.root.classList.toggle('hs-hidden', !v);
  }

  configure(hero) {
    const P = hero.powerSet.constructor;
    this.nameEl.textContent = P.displayName;
    this.root.style.setProperty('--hc', P.color);
    this.nameEl.style.setProperty('--hc', lighten(P.color));
    this.c = {};
    this.kbhelp.classList.toggle('hs-hidden', this.ui.isTouch);
    if (!this.ui.isTouch) {
      this.kbhelp.style.opacity = '1';
      clearTimeout(this._kbT);
      this._kbT = setTimeout(() => { this.kbhelp.style.opacity = '0.25'; }, 12000);
    }
  }

  _setFill(m, key, frac) {
    const q = Math.round(Math.max(0, Math.min(1, frac)) * 400) / 400;
    if (this.c[key] === q) return;
    this.c[key] = q;
    m.fill.style.transform = `scaleX(${q})`;
    if (m.lag) m.lag.style.transform = `scaleX(${q})`;
  }

  update(dt) {
    const g = this.game;
    const h = g.hero;
    // vignette decay
    if (this.vig > 0.001) {
      this.vig *= Math.exp(-dt * 3.5);
      this.vignette.style.opacity = this.vig.toFixed(3);
    } else if (this.vig) {
      this.vig = 0;
      this.vignette.style.opacity = '0';
    }
    if (!h) return;
    const hpF = h.health / h.stats.maxHealth;
    this._setFill(this.hp, 'hp', hpF);
    const low = hpF < 0.25 && h.alive;
    if (this.c.low !== low) {
      this.c.low = low;
      this.hp.el.classList.toggle('low', low);
      this.lowhp.style.opacity = low ? '1' : '0';
    }
    this._setFill(this.en, 'en', h.energy / h.stats.maxEnergy);

    const xm = h.extraMeter;
    if (!!xm !== this.c.hasX) {
      this.c.hasX = !!xm;
      this.xm.el.classList.toggle('hs-hidden', !xm);
    }
    if (xm) {
      if (this.c.xl !== xm.label) { this.c.xl = xm.label; this.xm.label.textContent = xm.label ?? ''; }
      if (this.c.xc !== xm.color) { this.c.xc = xm.color; this.xm.fill.style.background = xm.color ?? '#ff5a1f'; }
      this._setFill(this.xm, 'xm', (xm.value ?? 0) / (xm.max || 1));
    }

    // speed — hero runs in real time, so this is "felt" speed
    const kmh = h.velocity.length() * 3.6;
    const sTxt = kmh >= 1235 ? `MACH ${(kmh / 1235).toFixed(1)}` : String(Math.round(kmh));
    const still = kmh < 40;
    if (this.c.still !== still) { this.c.still = still; this.speedEl.classList.toggle('idle', still); }
    if (this.c.s !== sTxt) {
      this.c.s = sTxt;
      const mach = kmh >= 1235;
      this.speedEl.classList.toggle('mach', mach);
      this.speedEl.innerHTML = mach ? sTxt : `${sTxt}<small>KM/H</small>`;
    }

    const ds = g.destruction?.stats;
    if (ds) {
      const b = ds.destroyedBuildings ?? 0;
      const d = ds.debrisCount ?? 0;
      if (this.c.b !== b) {
        if (this.c.b !== undefined) this._flash(this.destEl, 'show', 2500);
        this.c.b = b;
        this.bEl.textContent = b;
      }
      if (this.c.dd !== d) { this.c.dd = d; this.dEl.textContent = d; }
    }

    // level + XP
    if (g.progress) {
      const lv = g.level ?? 1;
      const need = g.progress.xpToNext?.() ?? 1;
      const xp = Math.max(0, g.xp ?? 0);
      if (this.c.lv !== lv) { this.c.lv = lv; this.lvEl.textContent = lv; }
      const xq = Math.round(Math.min(1, xp / need) * 200) / 200;
      if (this.c.xp !== xq) { this.c.xp = xq; this.xpFill.style.transform = `scaleX(${xq})`; }
      const xt = `${xp}/${need} XP`;
      if (this.c.xt !== xt) {
        if (this.c.xt !== undefined) this._flash(this.xpRow, 'show', 2500);
        this.c.xt = xt;
        this.xpTxt.textContent = xt;
      }
    } else if (this.c.noXp !== true) {
      this.c.noXp = true;
      this.xpRow.classList.add('hs-hidden');
    }

    this._updateMission(dt);

    const showFps = this.ui.settings.showFps;
    if (this.c.fpsOn !== showFps) { this.c.fpsOn = showFps; this.fpsEl.classList.toggle('hs-hidden', !showFps); }
    if (showFps) {
      this._fpsT = (this._fpsT ?? 0) + dt;
      if (this._fpsT > 0.5) {
        this._fpsT = 0;
        const p = g.perf;
        const r = g.renderer?.info?.render;
        const fps = Math.round(p ? p.fps : g.fpsAvg ?? 0);
        const ms = p ? p.frameMs : 1000 / Math.max(1, g.fpsAvg ?? 60);
        const dc = p ? p.drawCalls : r?.calls ?? 0;
        const tri = p ? p.triangles : r?.triangles ?? 0;
        const budget = p?.budgetMs ?? (g.quality === 'low' ? 33.3 : 16.7);
        this.fpsEl.textContent = `${fps} FPS · ${ms.toFixed(1)} ms · ${dc} draws · ${tri >= 1e6 ? (tri / 1e6).toFixed(1) + 'M' : Math.round(tri / 1000) + 'k'} tris · ${String(g.quality).toUpperCase()}`;
        const lvl = ms <= budget * 1.05 ? 'ok' : ms <= budget * 1.3 ? 'warn' : 'bad';
        if (this.c.fpsLvl !== lvl) { this.c.fpsLvl = lvl; this.fpsEl.dataset.lvl = lvl; }
      }
    }
  }

  // ------------------------------------------------------------ mission panel
  _updateMission(dt) {
    const g = this.game;
    const m = g.missions?.active ?? null;
    if (m !== this._mission) {
      this._mission = m;
      this._objT = 0;
      if (m) {
        clearTimeout(this._quietT);
        this._plainKey = null;
        this.objective.classList.remove('hs-hidden', 'quiet');
        const col = typeof m.color === 'number' ? '#' + m.color.toString(16).padStart(6, '0') : m.color || '';
        this.objective.style.setProperty('--oc', col || 'var(--pop)');
        this.objective.style.borderColor = '';
        this.obj.title.textContent = m.title || 'Incident';
        this.c.oTxt = this.c.oDist = this.c.oTime = this.c.oAng = this.c.oBar = undefined;
      } else {
        this.obj.nav.classList.add('hs-hidden');
        this.obj.time.classList.add('hs-hidden');
        this.objective.style.removeProperty('--oc');
        this._renderPlain();
        return;
      }
    }
    if (!m) return;

    // target: rescue missions point at the safe zone once someone is being carried
    this._objT -= dt;
    if (this._objT <= 0) {
      this._objT = 0.2;
      this._target = m.type === 'rescue' && m.safe && m.civs?.some?.((c) => c.state === 'carried') ? m.safe : m.position;
      const txt = m.progressText ?? '';
      if (this.c.oTxt !== txt) { this.c.oTxt = txt; this.obj.text.textContent = txt; }
      const left = m.timeLimit ? Math.max(0, Math.ceil(m.timeLimit - (m.t ?? 0))) : null;
      if (this.c.oTime !== left) {
        this.c.oTime = left;
        this.obj.time.classList.toggle('hs-hidden', left == null);
        if (left != null) {
          this.obj.timeTxt.textContent = left >= 60 ? `${(left / 60) | 0}:${String(left % 60).padStart(2, '0')}` : `${left}s`;
          this.obj.time.classList.toggle('urgent', left <= 15);
        }
      }
      const frac = m.timeLimit ? Math.max(0, 1 - (m.t ?? 0) / m.timeLimit) : null;
      const fq = frac == null ? null : Math.round(frac * 100) / 100;
      if (this.c.oBar !== fq) {
        this.c.oBar = fq;
        this.obj.bar.classList.toggle('hs-hidden', fq == null);
        if (fq != null) this.obj.bar.firstChild.style.transform = `scaleX(${fq})`;
      }
    }

    // distance + screen-relative direction arrow (camera right/forward from matrixWorld; no allocations)
    const t = this._target;
    const h = g.hero;
    const cam = g.camera;
    if (!t || !h || !cam) return;
    const dx = t.x - h.position.x;
    const dz = t.z - h.position.z;
    const dist = Math.round(Math.hypot(dx, dz));
    const near = dist <= 15;
    const dTxt = near ? '' : dist >= 1000 ? `${(dist / 1000).toFixed(1)} km` : `${dist} m`;
    if (this.c.oDist !== dTxt) {
      this.c.oDist = dTxt;
      this.obj.dist.textContent = dTxt;
      this.obj.nav.classList.toggle('hs-hidden', near);
    }
    if (near) return;
    const e = cam.matrixWorld.elements;
    let rx = e[0], rz = e[2]; // camera right
    let fx = -e[8], fz = -e[10]; // camera forward
    const rl = Math.hypot(rx, rz) || 1;
    const fl = Math.hypot(fx, fz) || 1;
    rx /= rl; rz /= rl; fx /= fl; fz /= fl;
    const ang = Math.round((Math.atan2(dx * rx + dz * rz, dx * fx + dz * fz) * 180) / Math.PI / 3) * 3;
    if (this.c.oAng !== ang) { this.c.oAng = ang; this.obj.arrow.style.transform = `rotate(${ang}deg)`; }
  }

  _renderPlain() {
    const o = this.objective;
    const p = this._plain;
    if (!p?.text) {
      o.classList.add('hs-hidden');
      return;
    }
    o.classList.remove('hs-hidden');
    const key = `${p.opts.title ?? ''}|${p.text}`;
    if (this._plainKey !== key) {
      this._plainKey = key;
      o.classList.remove('quiet');
      clearTimeout(this._quietT);
      this._quietT = setTimeout(() => o.classList.add('quiet'), 5000);
    }
    this.obj.title.textContent = p.opts.title ?? 'OBJECTIVE';
    this.obj.text.textContent = p.text;
    o.style.borderColor = p.opts.color ?? '';
    this.setObjectiveProgress(p.opts.progress);
  }

  // ------------------------------------------------------------ objective + toasts (public via ui.*)
  /** Plain objective text. While a mission is active the structured mission panel takes precedence. */
  setObjective(text, opts = {}) {
    this._plain = text ? { text, opts } : null;
    if (!this.game.missions?.active) this._renderPlain();
  }

  setObjectiveProgress(p) {
    if (this._plain) this._plain.opts.progress = p;
    if (this.game.missions?.active) return; // mission panel owns the bar (time left)
    const bar = this.obj.bar;
    bar.classList.toggle('hs-hidden', p == null);
    if (p != null) bar.firstChild.style.transform = `scaleX(${Math.max(0, Math.min(1, p))})`;
  }

  toast(text, opts = {}) {
    const t = el('div', 'hs-toast' + (opts.big ? ' big' : ''));
    t.textContent = text;
    if (opts.color) t.style.setProperty('--tc', opts.color);
    this.toasts.appendChild(t);
    while (this.toasts.children.length > 2) this.toasts.firstChild.remove();
    const dur = opts.duration ?? (opts.big ? 2200 : 2800);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 400);
    }, dur);
    return t;
  }
}

function lighten(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const mix = (c) => Math.round(c + (255 - c) * 0.35);
  return `rgb(${mix(n >> 16)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
}

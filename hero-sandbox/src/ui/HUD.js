/**
 * In-game HUD: health / energy / optional extra meter, speed (km/h, Mach), destruction counters, FPS,
 * crosshair, damage vignette, objective panel and toasts, compass strip with mission markers (+ distance),
 * level / XP and chaos meters.
 */
const COMPASS_RANGE = Math.PI * 0.75; // half-width of the strip in radians of yaw
const CARDINALS = [['N', 0], ['NW', Math.PI / 4], ['W', Math.PI / 2], ['SW', (3 * Math.PI) / 4], ['S', Math.PI], ['SE', (-3 * Math.PI) / 4], ['E', -Math.PI / 2], ['NE', -Math.PI / 4]];
const wrapA = (a) => Math.atan2(Math.sin(a), Math.cos(a));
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
    this.pauseBtn = tl.appendChild(el('button', 'hs-pausebtn'));
    this.pauseBtn.setAttribute('aria-label', 'Pause');
    this.pauseBtn.addEventListener('click', () => ui.togglePause(true));
    const meters = tl.appendChild(el('div', 'hs-meters'));
    this.nameEl = meters.appendChild(el('div', 'hs-hero-name hs-display hs-ink'));
    this.hp = this._meter(meters, '', 'HP');
    this.en = this._meter(meters, 'e', 'EN');
    this.xm = this._meter(meters, 'x hs-hidden', '');

    const tr = root.appendChild(el('div', 'hs-tr'));
    this.speedEl = tr.appendChild(el('div', 'hs-speed hs-display hs-ink', '0<small>KM/H</small>'));
    this.destEl = tr.appendChild(el('div', 'hs-stat'));
    this.fpsEl = tr.appendChild(el('div', 'hs-fps hs-hidden'));

    // compass strip + mission markers
    const comp = (this.compass = tr.appendChild(el('div', 'hs-compass')));
    this.cards = CARDINALS.map(([t, a]) => {
      const c = comp.appendChild(el('span', 'card' + (t.length > 1 ? ' minor' : ''), t));
      return { el: c, a, x: null };
    });
    this.pips = [];
    this.markLabel = tr.appendChild(el('div', 'hs-marklabel hs-hidden'));
    // level / xp / chaos
    const prog = (this.progEl = tr.appendChild(el('div', 'hs-prog')));
    this.lvEl = prog.appendChild(el('b', 'hs-display', 'LV 1'));
    this.xpBar = prog.appendChild(el('span', 'bar xp', '<i></i>'));
    this.chaosBar = prog.appendChild(el('span', 'bar chaos', '<i></i>'));
    this.chaosBar.title = 'Chaos';

    this.objective = root.appendChild(el('div', 'hs-objective hs-hidden', '<h4 class="hs-display">OBJECTIVE</h4><div></div><div class="prog hs-hidden"><i></i></div>'));
    this.toasts = root.appendChild(el('div', 'hs-toasts'));

    this.kbhelp = root.appendChild(el('div', 'hs-kbhelp hs-hidden',
      '<kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move · <kbd>Mouse</kbd> look (click) · <kbd>Space</kbd> jump/up · <kbd>C</kbd> down<br>' +
      '<kbd>Shift</kbd> sprint/boost · <kbd>F</kbd> fly · <kbd>E</kbd> grab · <kbd>LMB</kbd>/<kbd>1</kbd> <kbd>RMB</kbd>/<kbd>2</kbd> <kbd>Q</kbd> <kbd>R</kbd> powers · <kbd>Esc</kbd> pause'));

    const ev = this.game.events;
    ev.on('progress:levelup', ({ level } = {}) => {
      this.toast(`LEVEL ${level ?? this.game.level}!`, { big: true, color: '#ffd21f', duration: 1800 });
      ui.haptic([15, 40, 25]);
      this.game.audio?.play('ui_select', { volume: 0.8, pitch: 1.25 });
    });
    ev.on('hero:damaged', ({ amount } = {}) => {
      const h = this.game.hero;
      if (!h) return;
      const f = Math.min(1, 0.25 + (amount / h.stats.maxHealth) * 6);
      this.vig = Math.max(this.vig, f);
      if (f > 0.5) ui.haptic(Math.round(20 + f * 40));
    });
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
      const rdy = !!xm.ready;
      if (this.c.xr !== rdy) {
        this.c.xr = rdy;
        this.xm.el.classList.toggle('ready', rdy);
        if (rdy) this.ui.haptic(25);
      }
    }

    // speed — hero runs in real time, so this is "felt" speed
    const kmh = h.velocity.length() * 3.6;
    const sTxt = kmh >= 1235 ? `MACH ${(kmh / 1235).toFixed(1)}` : String(Math.round(kmh));
    if (this.c.s !== sTxt) {
      this.c.s = sTxt;
      const mach = kmh >= 1235;
      this.speedEl.classList.toggle('mach', mach);
      this.speedEl.innerHTML = mach ? sTxt : `${sTxt}<small>KM/H</small>`;
    }

    const ds = g.destruction?.stats;
    if (ds) {
      const t = `🏢 ${ds.destroyedBuildings ?? 0}  ·  🧱 ${ds.debrisCount ?? 0}`;
      if (this.c.d !== t) { this.c.d = t; this.destEl.textContent = t; }
    }
    this._updateCompass(g, h);
    this._updateProgress(g);

    const showFps = this.ui.settings.showFps;
    if (this.c.fpsOn !== showFps) { this.c.fpsOn = showFps; this.fpsEl.classList.toggle('hs-hidden', !showFps); }
    if (showFps) {
      this._fpsT = (this._fpsT ?? 0) + dt;
      if (this._fpsT > 0.5) {
        this._fpsT = 0;
        const r = g.renderer?.info?.render;
        this.fpsEl.textContent = `${Math.round(g.fpsAvg ?? 0)} FPS · ${r?.calls ?? 0} dc · ${g.quality}`;
      }
    }
  }

  // ------------------------------------------------------------ compass + progress
  _x(rel) {
    // rel > 0 = to the left of the view direction
    return Math.round((50 - (rel / COMPASS_RANGE) * 50) * 10) / 10;
  }

  _updateCompass(g, h) {
    const yaw = g.cameraRig?.yaw ?? 0;
    for (const c of this.cards) {
      const rel = wrapA(c.a - yaw);
      const vis = Math.abs(rel) < COMPASS_RANGE;
      const x = vis ? this._x(rel) : -1;
      if (c.x !== x) {
        c.x = x;
        c.el.style.display = vis ? '' : 'none';
        if (vis) c.el.style.left = x + '%';
      }
    }
    const marks = g.missions?.markers ?? [];
    while (this.pips.length < Math.min(marks.length, 4)) {
      const p = this.compass.appendChild(el('i', 'pip'));
      this.pips.push({ el: p, key: '' });
    }
    let nearest = null;
    let nd = Infinity;
    this.pips.forEach((p, i) => {
      const m = marks[i];
      const pos = m?.position;
      if (!pos || !Number.isFinite(pos.x)) {
        if (p.key !== 'off') { p.key = 'off'; p.el.style.display = 'none'; }
        return;
      }
      const dx = pos.x - h.position.x,
        dz = pos.z - h.position.z;
      const d = Math.hypot(dx, dz);
      if (d < nd) { nd = d; nearest = m; }
      const rel = wrapA(Math.atan2(-dx, -dz) - yaw);
      const edge = Math.abs(rel) >= COMPASS_RANGE;
      const x = this._x(Math.max(-COMPASS_RANGE, Math.min(COMPASS_RANGE, rel)));
      const key = `${x}|${edge}|${m.color}`;
      if (p.key !== key) {
        p.key = key;
        p.el.style.display = '';
        p.el.style.left = x + '%';
        p.el.style.setProperty('--pc', m.color ?? '#ffd21f');
        p.el.classList.toggle('edge', edge);
      }
    });
    const txt = nearest ? `${nearest.label ?? 'Objective'} · ${nd >= 1000 ? (nd / 1000).toFixed(1) + ' km' : Math.round(nd) + ' m'}` : '';
    if (this.c.ml !== txt) {
      this.c.ml = txt;
      this.markLabel.textContent = txt;
      this.markLabel.classList.toggle('hs-hidden', !txt);
      if (nearest?.color) this.markLabel.style.color = nearest.color;
    }
  }

  _updateProgress(g) {
    const lv = g.level ?? 1;
    if (this.c.lv !== lv) { this.c.lv = lv; this.lvEl.textContent = `LV ${lv}`; }
    const need = g.npcs?.progress?.xpToNext?.() ?? 0;
    const xf = need > 0 ? Math.max(0, Math.min(1, (g.xp ?? 0) / need)) : 0;
    const xq = Math.round(xf * 100) / 100;
    if (this.c.xp !== xq) { this.c.xp = xq; this.xpBar.firstChild.style.transform = `scaleX(${xq})`; }
    const raw = g.chaos ?? 0;
    const cf = Math.max(0, Math.min(1, raw > 1 ? raw / 100 : raw)); // documented 0..100; tolerate 0..1
    const cq = Math.round(cf * 100) / 100;
    if (this.c.ch !== cq) {
      this.c.ch = cq;
      this.chaosBar.firstChild.style.transform = `scaleX(${cq})`;
      this.chaosBar.classList.toggle('hot', cf > 0.7);
    }
  }

  // ------------------------------------------------------------ objective + toasts (public via ui.*)
  setObjective(text, opts = {}) {
    const o = this.objective;
    if (!text) {
      o.classList.add('hs-hidden');
      return;
    }
    o.classList.remove('hs-hidden');
    o.querySelector('h4').textContent = opts.title ?? 'OBJECTIVE';
    o.children[1].textContent = text;
    this.setObjectiveProgress(opts.progress);
    if (opts.color) o.style.borderColor = opts.color;
    else o.style.borderColor = '';
  }

  setObjectiveProgress(p) {
    const bar = this.objective.querySelector('.prog');
    bar.classList.toggle('hs-hidden', p == null);
    if (p != null) bar.firstChild.style.transform = `scaleX(${Math.max(0, Math.min(1, p))})`;
  }

  toast(text, opts = {}) {
    const t = el('div', 'hs-toast' + (opts.big ? ' big' : ''));
    t.textContent = text;
    if (opts.color) t.style.setProperty('--tc', opts.color);
    this.toasts.appendChild(t);
    while (this.toasts.children.length > 3) this.toasts.firstChild.remove();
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

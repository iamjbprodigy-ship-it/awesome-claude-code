import { icon } from './icons.js';

/** Title / character select, pause menu, defeat screen. */
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Fallback copy if a power set hasn't filled in description / static abilityNames yet.
const FALLBACK = {
  paragon: { emblem: '☀', desc: 'Sun-fuelled alien. Flies faster than sound, shrugs off tank shells, melts steel with heat vision and freezes it with arctic breath.', abilities: ['Punch', 'Heat Vision', 'Frost Breath', 'Solar Flare'] },
  volt: { emblem: 'ϟ', desc: 'The fastest thing alive. Runs up walls and across water, perceives the world in slow motion and strikes a hundred times a second.', abilities: ['Rapid Strikes', 'Lightning Dash', 'Tornado', 'Overdrive'] },
  titan: { emblem: '✊', desc: 'Pure, unstoppable rage. Leaps kilometres, claps shockwaves, throws cars like baseballs — and the angrier he gets the stronger he becomes.', abilities: ['Smash', 'Thunder Clap', 'Ground Pound', 'Rampage'] },
  vanguard: { emblem: '◎', desc: 'Genius in a flying armoured suit. Jet thrusters, palm repulsors, swarms of micro-missiles and a chest beam that cuts through towers.', abilities: ['Repulsor', 'Micro-Missiles', 'Shield', 'Unibeam'] },
};
const STAT_LABELS = [['strength', 'STR'], ['speed', 'SPD'], ['durability', 'DUR'], ['range', 'RNG']];

export class SelectScreen {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    this.selected = ui.settings.lastHero && ui.game.powerSets.some((p) => p.id === ui.settings.lastHero) ? ui.settings.lastHero : ui.game.powerSets[0]?.id;
    const root = (this.root = el('div', 'hs-layer hs-select'));
    root.dataset.hideOnStart = '';

    const head = root.appendChild(el('div', 'hs-head'));
    head.appendChild(el('div', 'hs-logo hs-display hs-ink', 'HERO <b>SANDBOX</b>'));
    head.appendChild(el('div', 'hs-sub hs-display', 'Choose your power'));
    head.appendChild(el('div', 'hs-spacer'));
    this.backBtn = head.appendChild(el('button', 'hs-iconbtn hs-hidden', icon('close')));
    this.backBtn.setAttribute('aria-label', 'Back to game');
    this.backBtn.addEventListener('click', () => { this.ui.click(); this.ui.closeSelect(); });
    const gear = head.appendChild(el('button', 'hs-iconbtn', icon('gear')));
    gear.setAttribute('aria-label', 'Settings');
    gear.addEventListener('click', () => { this.ui.click(); this.ui.openPause({ fromTitle: true }); });

    const cards = root.appendChild(el('div', 'hs-cards'));
    this.cards = {};
    for (const P of this.game.powerSets) {
      const fb = FALLBACK[P.id] ?? { emblem: '★', desc: '', abilities: [] };
      const c = cards.appendChild(el('button', 'hs-card'));
      c.dataset.hero = P.id;
      c.style.setProperty('--c', P.color);
      const r = P.ratings ?? {};
      const stats = STAT_LABELS.map(([k, lb]) => {
        const v = Math.max(0, Math.min(5, Math.round(r[k] ?? 3)));
        return `<span>${lb}</span><span class="hs-bar">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= v ? 'on' : ''}"></i>`).join('')}</span>`;
      }).join('');
      c.innerHTML = `<div class="hs-card-top"><span class="hs-burst">✸</span><span class="hs-emblem">${esc(P.emblem ?? fb.emblem)}</span></div>
        <div class="hs-card-body"><div class="hs-card-name hs-display">${esc(P.displayName)}</div>
        <div class="hs-card-tag">${esc(P.tagline)}</div><div class="hs-stats">${stats}</div></div>`;
      c.addEventListener('click', () => {
        if (this.selected === P.id) return this.play();
        this.select(P.id);
        this.game.audio?.play('ui_select', { volume: 0.5 });
      });
      this.cards[P.id] = c;
    }

    const foot = root.appendChild(el('div', 'hs-foot'));
    this.detail = foot.appendChild(el('div', 'hs-detail'));
    this.playBtn = foot.appendChild(el('button', 'hs-play hs-display', '<span>PLAY ▶</span>'));
    this.playBtn.dataset.play = '';
    this.playBtn.addEventListener('click', () => this.play());
    this.select(this.selected);
  }

  select(id) {
    this.selected = id;
    for (const [k, c] of Object.entries(this.cards)) c.classList.toggle('sel', k === id);
    const P = this.game.powerSets.find((p) => p.id === id);
    if (!P) return;
    const fb = FALLBACK[P.id] ?? { desc: '', abilities: [] };
    const names = Array.isArray(P.abilityNames) && P.abilityNames.length ? P.abilityNames : fb.abilities;
    const desc = P.description || fb.desc;
    this.detail.style.setProperty('--c', P.color);
    this.detail.innerHTML = `<p>${esc(desc)}</p><div class="hs-chips">${names
      .map((n, i) => `<span class="hs-chip${i === 3 ? ' ult' : ''}">${i === 3 ? '★ ' : ''}${esc(n)}</span>`)
      .join('')}</div>`;
  }

  play() {
    if (!this.selected) return;
    this.ui.click();
    this.game.audio?.unlock();
    this.game.audio?.play('ui_select', { volume: 0.7, pitch: 1.5 });
    this.ui.startHero(this.selected);
  }

  show(v, { canGoBack = false } = {}) {
    this.root.classList.toggle('hs-hidden', !v);
    this.backBtn.classList.toggle('hs-hidden', !canGoBack);
    if (v) this.select(this.game.hero?.powerSet.constructor.id ?? this.selected);
  }

  /** Entrance after the splash fades: cards deal in one by one (CSS, compositor-only). */
  reveal() {
    const r = this.root;
    r.classList.remove('hs-enter');
    void r.offsetWidth; // restart animations (one-off)
    r.classList.add('hs-enter');
    setTimeout(() => r.classList.remove('hs-enter'), 1200);
  }
}

// ------------------------------------------------------------------------------------------------
export class PauseMenu {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    const s = ui.settings;
    const root = (this.root = el('div', 'hs-layer hs-modal hs-hidden'));
    root.addEventListener('click', (e) => { if (e.target === root) ui.closePause(); });
    const panel = root.appendChild(el('div', 'hs-panel hs-pause'));

    const left = panel.appendChild(el('div', 'hs-col'));
    this.title = left.appendChild(el('h2', 'hs-display', 'Paused'));
    this.statsEl = left.appendChild(el('div', 'hs-pstats'));
    this.resumeBtn = this._btn(left, 'Resume', 'primary', () => ui.closePause(), 'play');
    this.switchBtn = this._btn(left, 'Switch Hero', '', () => ui.openSelect(), 'swap');
    this._btn(left, 'Fullscreen', '', () => ui.toggleFullscreen(), 'full');
    left.appendChild(el('div', 'hs-note', 'Tip: drag the attack button to aim while firing.'));

    const right = panel.appendChild(el('div', 'hs-col'));
    right.appendChild(el('h2', 'hs-display', 'Settings')).style.fontSize = 'calc(var(--u) * 20px)';

    const q = this._row(right, 'Graphics');
    const seg = q.appendChild(el('div', 'hs-seg'));
    this.qBtns = {};
    for (const lv of ['auto', 'low', 'medium', 'high']) {
      const b = seg.appendChild(el('button', '', lv === 'medium' ? 'Med' : lv[0].toUpperCase() + lv.slice(1)));
      b.addEventListener('click', () => this._setQuality(lv));
      this.qBtns[lv] = b;
    }
    this.qNote = right.appendChild(el('div', 'hs-note hs-qnote'));

    this.sens = this._slider(right, 'Look sensitivity', 0.3, 2.5, 0.05, s.sensitivity, (v) => { s.sensitivity = v; ui.applySettings(); });
    this.vol = this._slider(right, 'Sound volume', 0, 1, 0.01, s.volume, (v) => { s.volume = v; ui.applySettings(); });
    this._switch(right, 'Invert look Y', 'invertY');
    this._switch(right, 'Haptics', 'haptics');
    this._switch(right, 'Performance stats', 'showFps');
  }

  /** 'auto' | 'low' | 'medium' | 'high'. Applied live through game.perf when available (keeps progress), else reload. */
  _setQuality(lv) {
    const ui = this.ui;
    const s = ui.settings;
    const g = this.game;
    ui.click();
    if (lv === 'auto') {
      if (s.autoQuality && !s.quality) return;
      s.autoQuality = true;
      s.quality = null; // next launch picks for the device again
      try {
        const u = new URL(location.href);
        u.searchParams.delete('q');
        history.replaceState(history.state, '', u);
      } catch {
        /* ignore */
      }
      if (g.perf) {
        g.perf.autoQuality = true;
        g.perf.steppedDown = false;
      }
      ui.save();
      this._syncQuality();
      return;
    }
    s.autoQuality = false;
    if (g.perf) g.perf.autoQuality = false;
    if (lv === g.quality) {
      s.quality = lv;
      ui.save();
      this._syncQuality();
      return;
    }
    if (g.perf?.setQuality) {
      g.perf.setQuality(lv, { auto: false }); // also persists s.quality
      ui.save();
      this._syncQuality();
      return;
    }
    s.quality = lv;
    ui.save();
    const u = new URL(location.href);
    u.searchParams.set('q', lv);
    location.replace(u.toString());
  }

  _syncQuality() {
    const s = this.ui.settings;
    const cur = this.game.quality;
    const auto = s.autoQuality !== false;
    for (const [lv, b] of Object.entries(this.qBtns)) {
      b.classList.toggle('on', lv === 'auto' ? auto : !auto && lv === cur);
      b.classList.toggle('cur', auto && lv === cur);
    }
    const name = cur ? cur[0].toUpperCase() + cur.slice(1) : '';
    this.qNote.textContent = auto ? `Auto: running at ${name}. Lowers itself if frames drop.` : `Fixed at ${name}. Shadows and anti-aliasing update on next launch.`;
  }

  _btn(parent, label, cls, fn, ic) {
    const b = parent.appendChild(el('button', 'hs-mbtn hs-display ' + cls, `${ic ? icon(ic) : ''}<span>${esc(label)}</span>`));
    b.addEventListener('click', () => { this.ui.click(); fn(); });
    return b;
  }

  _row(parent, label) {
    const r = parent.appendChild(el('div', 'hs-row'));
    r.appendChild(el('span', '', label));
    return r;
  }

  _slider(parent, label, min, max, step, val, fn) {
    const r = this._row(parent, label);
    const i = r.appendChild(el('input'));
    Object.assign(i, { type: 'range', min, max, step, value: val });
    i.addEventListener('input', () => fn(parseFloat(i.value)));
    i.addEventListener('change', () => { this.ui.save(); this.game.audio?.play('ui_click', { volume: 0.4 }); });
    return i;
  }

  _switch(parent, label, key) {
    const r = this._row(parent, label);
    const b = r.appendChild(el('button', 'hs-switch'));
    b.setAttribute('aria-label', label);
    const sync = () => b.classList.toggle('on', !!this.ui.settings[key]);
    sync();
    (this.syncs ??= []).push(sync);
    b.addEventListener('click', () => {
      this.ui.settings[key] = !this.ui.settings[key];
      sync();
      this.ui.applySettings();
      this.ui.save();
      this.ui.click();
      if (key === 'haptics' && this.ui.settings.haptics) this.ui.haptic(30);
    });
  }

  show(v, { fromTitle = false } = {}) {
    this.root.classList.toggle('hs-hidden', !v);
    if (!v) return;
    this.title.textContent = fromTitle ? 'Options' : 'Paused';
    this.resumeBtn.lastChild.textContent = fromTitle ? 'Back' : 'Resume';
    this.switchBtn.classList.toggle('hs-hidden', fromTitle);
    this._syncQuality();
    const g = this.game;
    const hs = g.heroStats;
    this.statsEl.classList.toggle('hs-hidden', fromTitle || !g.progress);
    if (!fromTitle && g.progress) {
      const parts = [`Level ${g.level ?? 1}`, `${g.xp ?? 0}/${g.progress.xpToNext?.() ?? '?'} XP`];
      if (hs) parts.push(`${hs.missions ?? 0} incidents`, `${hs.defeated ?? 0} defeated`);
      if ((g.chaos ?? 0) >= 1) parts.push(`chaos ${Math.round(g.chaos)}%`);
      this.statsEl.textContent = parts.join(' · ');
    }
    this.sens.value = this.ui.settings.sensitivity;
    this.vol.value = this.ui.settings.volume;
    this.syncs?.forEach((f) => f());
  }
}

// ------------------------------------------------------------------------------------------------
export class DeathScreen {
  constructor(ui) {
    this.ui = ui;
    const root = (this.root = el('div', 'hs-layer hs-modal hs-hidden'));
    const p = root.appendChild(el('div', 'hs-panel hs-death'));
    p.appendChild(el('h2', 'hs-display', 'You were defeated'));
    this.msg = p.appendChild(el('p', '', 'Even heroes fall. Get back up.'));
    const row = p.appendChild(el('div', 'hs-col'));
    const r = row.appendChild(el('button', 'hs-mbtn hs-display primary', 'Respawn'));
    r.dataset.respawn = '';
    r.addEventListener('click', () => { ui.click(); ui.respawn(); });
    const s = row.appendChild(el('button', 'hs-mbtn hs-display', 'Switch Hero'));
    s.addEventListener('click', () => { ui.click(); this.show(false); ui.openSelect(); });
  }

  show(v) {
    this.root.classList.toggle('hs-hidden', !v);
  }
}

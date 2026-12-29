/**
 * Multi-touch controls for landscape phones.
 *   left half   : floating joystick (appears under the thumb) -> input.setMove(x, y)
 *   right half  : drag to look -> input.addLook(dx, dy)
 *   buttons     : right-hand cluster, hold semantics (setButton true on touchstart, false on end/cancel).
 * Every touch is tracked by identifier, so move + look + several buttons work at the same time.
 * A1/A2 also act as look surfaces while held (drag the fire button to aim, like most mobile shooters).
 */
import { icon, abilityIcon } from './icons.js';

const R = 60; // joystick radius in CSS px (scaled by --u)
const DEAD = 0.12;

// centre positions measured from the bottom-right corner, in "u" (≈ px at 390px tall)
const LAYOUT = {
  a1: { x: 70, y: 70, s: 80 },
  a2: { x: 156, y: 48, s: 56 },
  a3: { x: 140, y: 128, s: 56 },
  a4: { x: 58, y: 160, s: 58 },
  jump: { x: 228, y: 48, s: 56 },
  descend: { x: 222, y: 114, s: 46 },
  sprint: { x: 296, y: 42, s: 44 },
  interact: { x: 120, y: 200, s: 42 },
  fly: { x: 46, y: 232, s: 44 },
};

export class TouchControls {
  constructor(ui) {
    this.ui = ui;
    this.game = ui.game;
    this.input = ui.game.input;
    this.frame = 0;
    this.stick = null; // { id, ox, oy }
    this.look = null; // { id, x, y }
    this.btnTouches = new Map(); // touchId -> { name, x, y, aim }
    this.pendingRelease = new Map(); // button -> frame pressed
    this.pressFrame = {};
    this.sprintLatched = false;
    this.cache = {};

    const root = (this.root = document.createElement('div'));
    root.className = 'hs-layer hs-touchroot';
    const layer = (this.layer = document.createElement('div'));
    layer.className = 'hs-touch';
    root.appendChild(layer);

    this.stickEl = document.createElement('div');
    this.stickEl.className = 'hs-stick idle';
    this.knob = document.createElement('div');
    this.knob.className = 'hs-knob';
    this.stickEl.appendChild(this.knob);
    root.appendChild(this.stickEl);

    this.btns = {};
    for (const [name, pos] of Object.entries(LAYOUT)) {
      const b = document.createElement('button');
      b.className = `hs-btn ${name}` + (pos.s < 56 ? ' small' : '');
      b.dataset.btn = name;
      b.style.setProperty('--x', pos.x);
      b.style.setProperty('--y', pos.y);
      b.style.setProperty('--s', pos.s);
      b.innerHTML = '<span class="rp"></span><div class="cd"></div><span class="ic"></span><span class="lb"></span><span class="cdt"></span>';
      b.setAttribute('aria-label', name);
      root.appendChild(b);
      this.btns[name] = { el: b, ic: b.querySelector('.ic'), lb: b.querySelector('.lb'), cd: b.querySelector('.cd'), cdt: b.querySelector('.cdt'), rp: b.querySelector('.rp') };
      this._bindButton(name, b);
    }
    this._setStatic('jump', 'jump', 'Jump');
    this._setStatic('descend', 'descend', 'Down');
    this._setStatic('sprint', 'sprint', 'Sprint');
    this._setStatic('interact', 'hand', 'Grab');
    this._setStatic('fly', 'fly', 'Fly');
    this.btns.fly.el.classList.add('toggle');
    this.btns.sprint.el.classList.add('toggle');

    const opt = { passive: false };
    layer.addEventListener('touchstart', (e) => this._layerStart(e), opt);
    layer.addEventListener('touchmove', (e) => this._layerMove(e), opt);
    layer.addEventListener('touchend', (e) => this._layerEnd(e), opt);
    layer.addEventListener('touchcancel', (e) => this._layerEnd(e), opt);
    this._placeIdleStick();
  }

  _setStatic(name, ic, label) {
    this.btns[name].ic.innerHTML = icon(ic);
    if (label != null) this.btns[name].lb.textContent = label;
  }

  /** Press feedback: a ring that pops out of the button (compositor-only animation, no layout). */
  _ripple(b) {
    b.rp?.animate?.([{ transform: 'scale(.55)', opacity: 0.85 }, { transform: 'scale(1.3)', opacity: 0 }], { duration: 340, easing: 'cubic-bezier(.2,.7,.3,1)' });
  }

  _u() {
    return parseFloat(getComputedStyle(this.ui.root).getPropertyValue('--u')) || 1;
  }

  _placeIdleStick() {
    const u = this._u();
    const x = 120 * u + (this.ui.safe?.l ?? 0);
    const y = innerHeight - 110 * u;
    this.stickEl.style.left = x + 'px';
    this.stickEl.style.top = y + 'px';
    this.knob.style.transform = '';
  }

  // ------------------------------------------------------------ joystick / look surface
  _layerStart(e) {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (t.clientX < innerWidth * 0.45 && !this.stick) {
        const u = this._u();
        const m = R * u + 8;
        const ox = Math.max(m, Math.min(t.clientX, innerWidth * 0.45));
        const oy = Math.max(m, Math.min(t.clientY, innerHeight - m));
        this.stick = { id: t.identifier, ox, oy, r: R * u };
        this.stickEl.style.left = ox + 'px';
        this.stickEl.style.top = oy + 'px';
        this.stickEl.classList.add('on');
        this.stickEl.classList.remove('idle');
        this._stickMove(t.clientX, t.clientY);
      } else if (!this.look) {
        this.look = { id: t.identifier, x: t.clientX, y: t.clientY };
      }
    }
  }

  _layerMove(e) {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (this.stick && t.identifier === this.stick.id) this._stickMove(t.clientX, t.clientY);
      else if (this.look && t.identifier === this.look.id) {
        this.input.addLook(t.clientX - this.look.x, t.clientY - this.look.y);
        this.look.x = t.clientX;
        this.look.y = t.clientY;
      }
    }
  }

  _layerEnd(e) {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (this.stick && t.identifier === this.stick.id) this._stickEnd();
      else if (this.look && t.identifier === this.look.id) this.look = null;
    }
  }

  _stickMove(x, y) {
    const s = this.stick;
    let dx = x - s.ox;
    let dy = y - s.oy;
    const d = Math.hypot(dx, dy);
    if (d > s.r) {
      // drag the base along so the thumb never "falls off" the stick
      const over = d - s.r;
      s.ox += (dx / d) * over;
      s.oy += (dy / d) * over;
      this.stickEl.style.left = s.ox + 'px';
      this.stickEl.style.top = s.oy + 'px';
      dx = x - s.ox;
      dy = y - s.oy;
    }
    this.knob.style.transform = `translate(${dx}px, ${dy}px)`;
    let nx = dx / s.r;
    let ny = -dy / s.r;
    const m = Math.hypot(nx, ny);
    if (m < DEAD) this.input.setMove(0, 0);
    else {
      const k = Math.min(1, (m - DEAD) / (1 - DEAD)) / m;
      nx *= k;
      ny *= k;
      this.input.setMove(nx, ny);
    }
  }

  _stickEnd() {
    this.stick = null;
    this.input.setMove(null);
    this.stickEl.classList.remove('on');
    this.stickEl.classList.add('idle');
    this._placeIdleStick();
    if (this.sprintLatched) this._setSprintLatch(false);
  }

  // ------------------------------------------------------------ buttons
  _bindButton(name, el) {
    const aim = name === 'a1' || name === 'a2';
    el.addEventListener('touchstart', (e) => {
      e.preventDefault();
      e.stopPropagation();
      for (const t of e.changedTouches) this.btnTouches.set(t.identifier, { name, x: t.clientX, y: t.clientY, aim, t0: performance.now() });
      this._press(name);
    }, { passive: false });
    el.addEventListener('touchmove', (e) => {
      e.preventDefault();
      for (const t of e.changedTouches) {
        const bt = this.btnTouches.get(t.identifier);
        if (bt?.aim) {
          this.input.addLook((t.clientX - bt.x) * 0.8, (t.clientY - bt.y) * 0.8);
          bt.x = t.clientX;
          bt.y = t.clientY;
        }
      }
    }, { passive: false });
    const end = (e) => {
      e.preventDefault();
      let dur = 0;
      for (const t of e.changedTouches) {
        const bt = this.btnTouches.get(t.identifier);
        if (bt) dur = performance.now() - bt.t0;
        this.btnTouches.delete(t.identifier);
      }
      // still held by another finger?
      for (const bt of this.btnTouches.values()) if (bt.name === name) return;
      this._release(name, dur);
    };
    el.addEventListener('touchend', end, { passive: false });
    el.addEventListener('touchcancel', end, { passive: false });
    // mouse fallback (devtools / hybrid laptops)
    el.addEventListener('mousedown', (e) => { e.preventDefault(); this._press(name); });
    el.addEventListener('mouseup', () => this._release(name, 0));
    el.addEventListener('mouseleave', () => { if (this.input.down(name) && !(name === 'sprint' && this.sprintLatched)) this._release(name, 999); });
  }

  _press(name) {
    const b = this.btns[name];
    b.el.classList.add('down');
    this._ripple(b);
    if (name === 'sprint' && this.sprintLatched) {
      this._setSprintLatch(false);
      this._sprintConsumed = true;
      return;
    }
    this.input.setButton(name, true);
    this.pressFrame[name] = this.frame;
    this.pendingRelease.delete(name);
    const st = this._abilityFor(name);
    if (name === 'a4' && st && st.cooldownLeft <= 0) this.ui.haptic([18, 30, 45]);
    else if (name.startsWith('a')) this.ui.haptic(8);
    if (name === 'fly' || name === 'jump') this.game.audio?.play('ui_click', { volume: 0.25 });
  }

  _release(name, dur) {
    const b = this.btns[name];
    b.el.classList.remove('down');
    if (name === 'sprint') {
      if (this._sprintConsumed) { this._sprintConsumed = false; return; }
      if (dur < 280) { this._setSprintLatch(true); return; } // tap = toggle, hold = hold
    }
    // a tap shorter than one frame must still be seen by the game: delay release until it was observed
    if (this.pressFrame[name] === this.frame) this.pendingRelease.set(name, this.frame);
    else this.input.setButton(name, false);
  }

  _setSprintLatch(v) {
    this.sprintLatched = v;
    this.input.setButton('sprint', v);
    this.btns.sprint.el.classList.toggle('on', v);
  }

  _abilityFor(name) {
    const i = { a1: 0, a2: 1, a3: 2, a4: 3 }[name];
    return i === undefined ? null : this.game.hero?.abilityState?.[i];
  }

  /** Release every touch/button (pause, death, hero swap, page hidden). */
  releaseAll() {
    this.btnTouches.clear();
    this.look = null;
    if (this.stick) this._stickEnd();
    this.input.setMove(null);
    for (const n of Object.keys(this.btns)) {
      this.btns[n].el.classList.remove('down');
      this.input.setButton(n, false);
    }
    this.sprintLatched = false;
    this.btns.sprint.el.classList.remove('on');
    this.pendingRelease.clear();
  }

  /** Called when a hero spawns: labels, icons, colour, which buttons exist. */
  configure(hero) {
    const names = ['a1', 'a2', 'a3', 'a4'];
    names.forEach((n, i) => {
      const st = hero.abilityState?.[i];
      const b = this.btns[n];
      b.ic.innerHTML = abilityIcon(hero.powerSet?.abilities?.[i]?.id, st?.icon);
      b.lb.textContent = st?.label ?? n.toUpperCase();
      // shrink long single words so they fit on the round button instead of being cut
      const longest = Math.max(1, ...String(b.lb.textContent).split(/[\s-]+/).map((w) => w.length));
      const fit = (LAYOUT[n].s / 86) * 10;
      b.lb.style.setProperty('--lk', Math.max(0.62, Math.min(1, fit / longest)).toFixed(2));
      b.el.setAttribute('aria-label', st?.label ?? n);
      this.cache[n] = {};
    });
    this.root.style.setProperty('--hc', hero.powerSet.constructor.color);
    this.btns.fly.el.classList.toggle('hs-hidden', !hero.stats.canFly);
    this.cache.flying = undefined;
    this._placeIdleStick();
    this.root.classList.add('labels');
    clearTimeout(this._labelT);
    this._labelT = setTimeout(() => this.root.classList.remove('labels'), 8000);
  }

  // ------------------------------------------------------------ per-frame
  update() {
    this.frame++;
    for (const [name, f] of this.pendingRelease) {
      if (this.frame > f) {
        this.input.setButton(name, false);
        this.pendingRelease.delete(name);
      }
    }
    const hero = this.game.hero;
    if (!hero) return;
    const flying = !!hero.flying;
    if (this.cache.flying !== flying) {
      this.cache.flying = flying;
      this.btns.descend.el.classList.toggle('hs-hidden', !flying);
      this.btns.jump.lb.textContent = flying ? 'Up' : 'Jump';
      this.btns.fly.el.classList.toggle('on', flying);
      this._setStatic('fly', flying ? 'land' : 'fly', flying ? 'Land' : 'Fly');
      this._setStatic('sprint', flying ? 'boost' : 'sprint', flying ? 'Boost' : 'Sprint');
    }
    ['a1', 'a2', 'a3', 'a4'].forEach((n, i) => {
      const st = hero.abilityState?.[i];
      if (!st) return;
      const b = this.btns[n];
      const c = this.cache[n] ?? (this.cache[n] = {});
      const p = st.cooldown > 0 ? Math.max(0, Math.min(1, st.cooldownLeft / st.cooldown)) : 0;
      const pq = Math.round(p * 60) / 60;
      if (c.p !== pq) {
        c.p = pq;
        b.cd.style.setProperty('--p', pq);
      }
      const txt = st.cooldownLeft > 0.05 && st.cooldown >= 1.5 ? (st.cooldownLeft < 1 ? st.cooldownLeft.toFixed(1) : String(Math.ceil(st.cooldownLeft))) : '';
      if (c.txt !== txt) {
        c.txt = txt;
        b.cdt.textContent = txt;
        b.ic.style.opacity = txt ? '0.25' : '';
      }
      const noen = st.cooldownLeft <= 0 && hero.energy < (st.energy ?? 0);
      if (c.noen !== noen) { c.noen = noen; b.el.classList.toggle('noen', noen); }
      const active = !!st.active;
      if (c.active !== active) { c.active = active; b.el.classList.toggle('active', active); }
      if (n === 'a4') {
        const cooling = st.cooldownLeft > 0;
        const ready = !cooling && !noen;
        if (c.ready !== ready) {
          const had = c.ready !== undefined;
          c.ready = ready;
          b.el.classList.toggle('ready', ready);
          b.el.classList.toggle('cooling', cooling);
          if (ready && had) this.ui.haptic(12); // ultimate charged
        }
      }
    });
  }

  layout() {
    if (!this.stick) this._placeIdleStick();
  }
}

/**
 * Splash / loading screen controller for the #boot overlay in index.html.
 *   const loader = new Loader();
 *   loader.stage(from, to, 'Status…', expectedSeconds)   bar creeps from->to (CSS transition, keeps moving
 *                                                           even while the main thread is busy building the city)
 *   loader.set(p, label?)                                  exact progress 0..1 (never goes backwards)
 *   await loader.paint()                                   yield until the browser has painted
 *   await loader.finish()                                  fill, fade out, remove #boot
 *   loader.fail(err)                                       error message + retry button
 * Missing DOM (tests) is tolerated: every method becomes a no-op.
 */
const TIPS = [
  'Drag the attack button to aim while firing.',
  'Tap sprint to lock it on, hold it for a burst.',
  'Collateral damage lowers the XP you earn.',
  'Beacons of light mark new incidents in the city.',
  'Fliers: tap Fly, then use Up and Down to change height.',
  'Pause any time to swap heroes or change graphics.',
];

export class Loader {
  constructor(el = document.getElementById('boot')) {
    this.el = el;
    this.p = 0;
    this.bar = el?.querySelector('.hs-boot-bar i') ?? null;
    this.status = el?.querySelector('.hs-boot-status') ?? null;
    this.pct = el?.querySelector('.hs-boot-pct') ?? null;
    this.tip = el?.querySelector('.hs-boot-tip') ?? null;
    this._stageId = 0;
    if (this.tip) {
      let i = (Math.random() * TIPS.length) | 0;
      this.tip.textContent = TIPS[i];
      this._tipT = setInterval(() => {
        i = (i + 1) % TIPS.length;
        this.tip.classList.add('swap');
        setTimeout(() => {
          this.tip.textContent = TIPS[i];
          this.tip.classList.remove('swap');
        }, 260);
      }, 3200);
    }
    // read the bar's live (transition-driven) width so the % text follows it
    const tick = () => {
      if (!this.el?.isConnected) return;
      this._readBar();
      this._raf = requestAnimationFrame(tick);
    };
    if (this.bar && typeof requestAnimationFrame === 'function') this._raf = requestAnimationFrame(tick);
  }

  set(p, label) {
    this._stageId++;
    p = Math.max(this.p, Math.min(1, p));
    this.p = p;
    if (this.bar) {
      this.bar.style.transition = 'transform .25s ease-out';
      this.bar.style.transform = `scaleX(${p.toFixed(4)})`;
    }
    if (label) this.label(label);
    this._showPct(p);
  }

  label(text) {
    if (this.status && this.status.textContent !== text) this.status.textContent = text;
  }

  stage(from, to, label, seconds = 2) {
    this.set(from, label);
    const id = this._stageId;
    if (!this.bar) return;
    const go = () => {
      if (id !== this._stageId || !this.bar) return;
      const target = from + (to - from) * 0.9;
      this.bar.style.transition = `transform ${seconds}s cubic-bezier(.12,.65,.3,1)`;
      this.bar.style.transform = `scaleX(${target.toFixed(4)})`;
    };
    requestAnimationFrame(() => requestAnimationFrame(go));
  }

  /** Resolve after the next paint, so DOM changes are on screen before blocking work starts. */
  paint() {
    return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  }

  async finish() {
    clearInterval(this._tipT);
    const el = this.el;
    el?.classList.add('hs-boot-ready');
    this.set(1, 'Ready!');
    if (!el) return;
    await wait(220);
    el.classList.add('hs-boot-done');
    await wait(560);
    cancelAnimationFrame(this._raf);
    el.remove();
  }

  fail(err) {
    clearInterval(this._tipT);
    const el = this.el;
    if (!el) return;
    el.classList.add('hs-boot-error');
    const webgl = /webgl|context/i.test(String(err?.message ?? err));
    this.label(webgl ? 'This device could not start 3D graphics.' : 'Something went wrong while loading.');
    if (this.tip) this.tip.textContent = String(err?.message ?? err ?? '').slice(0, 140);
    if (!el.querySelector('.hs-boot-retry')) {
      const b = document.createElement('button');
      b.className = 'hs-boot-retry';
      b.textContent = 'Try again';
      b.addEventListener('click', () => location.reload());
      el.appendChild(b);
    }
  }

  _readBar() {
    const t = getComputedStyle(this.bar).transform; // matrix(a, b, c, d, tx, ty)
    const m = /^matrix\(([-\d.e]+)/.exec(t);
    if (m) this._showPct(parseFloat(m[1]));
  }

  _showPct(p) {
    const v = Math.max(0, Math.min(100, Math.round(p * 100)));
    if (this.pct && this._pctV !== v) {
      this._pctV = v;
      this.pct.textContent = v + '%';
      this.el?.setAttribute('aria-valuenow', String(v));
    }
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

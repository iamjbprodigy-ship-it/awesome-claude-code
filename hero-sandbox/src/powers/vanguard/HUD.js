import * as THREE from 'three';

/**
 * Lightweight DOM targeting HUD (all elements prefixed `vg-`, removed on dispose).
 *  - hex reticle at screen centre (camera aim)
 *  - up to 10 lock-on brackets projected from world targets: teal = candidate, amber = missile inbound
 *  - flight readout (speed km/h, altitude) under the reticle while flying, overdrive charge ring
 */
const _p = new THREE.Vector3();
const MAX_BRACKETS = 10;

export class HUD {
  constructor(game) {
    this.game = game;
    const root = document.getElementById('ui') ?? document.body;
    const el = document.createElement('div');
    el.className = 'vg-hud';
    el.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:1;font:600 11px/1 ui-monospace,Menlo,monospace;color:#8ff4ff;letter-spacing:.08em';
    el.innerHTML = `
      <style>
        #ui .vg-hud, #ui .vg-hud *{pointer-events:none !important}
        .vg-hud .vg-ret{position:absolute;left:50%;top:50%;width:34px;height:34px;margin:-17px 0 0 -17px;pointer-events:none;transition:transform .08s}
        .vg-hud .vg-br{position:absolute;width:30px;height:30px;margin:-15px 0 0 -15px;pointer-events:none;display:none;color:#5ff0ff;filter:drop-shadow(0 0 3px #3fe0ff)}
        .vg-hud .vg-br.vg-lock{color:#ffb347;filter:drop-shadow(0 0 4px #ff9a2a);transform:rotate(45deg) scale(.85)}
        .vg-hud .vg-read{position:absolute;left:50%;top:50%;transform:translate(-50%,30px);white-space:nowrap;text-shadow:0 0 4px #000;opacity:.85;pointer-events:none}
      </style>
      <svg class="vg-ret" viewBox="-17 -17 34 34">
        <polygon points="0,-12 10.4,-6 10.4,6 0,12 -10.4,6 -10.4,-6" fill="none" stroke="#8ff4ff" stroke-width="1.4" opacity=".9"/>
        <circle r="1.6" fill="#cffbff"/>
        <path d="M0,-17V-13M0,13V17M-17,0H-13M13,0H17" stroke="#8ff4ff" stroke-width="1.4"/>
        <circle class="vg-charge" r="15" fill="none" stroke="#bffbff" stroke-width="2" stroke-dasharray="0 100" transform="rotate(-90)" pathLength="100"/>
      </svg>
      <div class="vg-read"></div>`;
    root.appendChild(el);
    this.el = el;
    this.ret = el.querySelector('.vg-ret');
    this.charge = el.querySelector('.vg-charge');
    this.read = el.querySelector('.vg-read');
    this.brackets = [];
    for (let i = 0; i < MAX_BRACKETS; i++) {
      const b = document.createElement('div');
      b.className = 'vg-br';
      b.innerHTML = '<svg viewBox="0 0 30 30" width="30" height="30"><path d="M1,9V1H9M21,1H29V9M29,21V29H21M9,29H1V21" fill="none" stroke="currentColor" stroke-width="2.2"/></svg>';
      el.appendChild(b);
      this.brackets.push(b);
    }
    this.lastRead = '';
  }

  /**
   * @param {Array<{target, locked:boolean}>} marks
   * @param {{flying:boolean, speed:number, alt:number, charge:number, recoil:number}} s
   */
  update(marks, s) {
    const cam = this.game.camera;
    const w = this.el.clientWidth || innerWidth;
    const h = this.el.clientHeight || innerHeight;
    let n = 0;
    for (const m of marks) {
      if (n >= MAX_BRACKETS) break;
      const pos = m.target.pos(_p);
      if (!pos) continue;
      pos.project(cam);
      if (pos.z > 1 || Math.abs(pos.x) > 1.05 || Math.abs(pos.y) > 1.05) continue;
      const b = this.brackets[n++];
      b.style.display = 'block';
      b.style.left = `${((pos.x + 1) / 2) * w}px`;
      b.style.top = `${((1 - pos.y) / 2) * h}px`;
      const cls = m.locked ? 'vg-br vg-lock' : 'vg-br';
      if (b.className !== cls) b.className = cls;
    }
    for (let i = n; i < MAX_BRACKETS; i++) if (this.brackets[i].style.display !== 'none') this.brackets[i].style.display = 'none';

    this.charge.setAttribute('stroke-dasharray', `${Math.round(s.charge * 100)} 100`);
    this.ret.style.transform = s.recoil > 0 ? `scale(${1 + s.recoil * 0.6})` : '';
    const txt = s.flying ? `${Math.round(s.speed * 3.6)} KM/H · ALT ${Math.max(0, Math.round(s.alt))} M${s.boost ? ' · AFTERBURNER' : ''}` : '';
    if (txt !== this.lastRead) {
      this.read.textContent = txt;
      this.lastRead = txt;
    }
  }

  dispose() {
    this.el.remove();
  }
}

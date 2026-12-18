/**
 * Device-agnostic input state. Keyboard/mouse is wired here for desktop testing;
 * the touch layer (src/ui/TouchControls.js) writes into the same state via the setters.
 *
 * Read each frame:
 *   input.move   {x, y}  -1..1  (x = strafe right, y = forward)
 *   input.look   {x, y}  accumulated look delta in "pixels" since last frame (consumed by CameraRig)
 *   input.vertical       -1..1  (flight up/down; jump button = up, descend button = down)
 *   input.down(name)     button held
 *   input.pressed(name)  went down this frame
 *   input.released(name) went up this frame
 *   input.pressedWithin(name, secs)  pressed at most `secs` ago and not yet consumed (input buffering)
 *   input.consume(name)              mark the buffered press as used (so it fires once)
 *   input.moveRaw {x, y}             stick before the response curve (move is curved: fine control near centre)
 *   input.lookTime                   performance.now()/1000 of the last look input (camera auto-recenter)
 *   input.lastLookSource             'touch' | 'mouse' | null
 *   input.moveCurve                  stick response exponent (1 = linear; default 1.5 for touch)
 * Button names: jump, sprint, fly, descend, a1, a2, a3, a4, interact, pause
 */
export const BUTTONS = ['jump', 'sprint', 'fly', 'descend', 'a1', 'a2', 'a3', 'a4', 'interact', 'pause'];

const KEYMAP = {
  Space: 'jump',
  ShiftLeft: 'sprint',
  ShiftRight: 'sprint',
  KeyF: 'fly',
  ControlLeft: 'descend',
  KeyC: 'descend',
  Digit1: 'a1',
  Digit2: 'a2',
  Digit3: 'a3',
  Digit4: 'a4',
  KeyQ: 'a3',
  KeyR: 'a4',
  KeyE: 'interact',
  Escape: 'pause',
};

export class Input {
  constructor(canvas) {
    this.canvas = canvas;
    this.move = { x: 0, y: 0 };
    this.look = { x: 0, y: 0 };
    this.vertical = 0;
    this.state = Object.fromEntries(BUTTONS.map((b) => [b, false]));
    this.prev = { ...this.state };
    this.touchMove = null; // {x,y} set by touch joystick; overrides keyboard when non-null
    this.keys = new Set();
    this.isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
    this.moveRaw = { x: 0, y: 0 };
    this.moveCurve = 1.5;
    this.lookTime = 0;
    this.lastLookSource = null;
    this._pressT = Object.fromEntries(BUTTONS.map((b) => [b, -1e9])); // seconds of last press edge
    this._consumed = Object.fromEntries(BUTTONS.map((b) => [b, true]));
    this._bindDesktop();
  }

  _bindDesktop() {
    addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      const b = KEYMAP[e.code];
      if (b) this.state[b] = true;
    });
    addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      const b = KEYMAP[e.code];
      if (b) this.state[b] = false;
    });
    addEventListener('blur', () => {
      this.keys.clear();
      for (const b of BUTTONS) this.state[b] = false;
    });
    this.canvas.addEventListener('mousedown', (e) => {
      if (this.isTouch) return;
      if (document.pointerLockElement !== this.canvas) this.canvas.requestPointerLock?.();
      if (e.button === 0) this.state.a1 = true;
      if (e.button === 2) this.state.a2 = true;
    });
    addEventListener('mouseup', (e) => {
      if (e.button === 0) this.state.a1 = false;
      if (e.button === 2) this.state.a2 = false;
    });
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    addEventListener('mousemove', (e) => {
      if (document.pointerLockElement === this.canvas) {
        this.addLook(e.movementX, e.movementY);
      }
    });
  }

  // ---- setters used by touch controls ----
  setMove(x, y) {
    this.touchMove = x === null ? null : { x, y };
  }
  addLook(dx, dy) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.look.x += dx;
    this.look.y += dy;
    if (dx || dy) {
      this.lookTime = performance.now() / 1000;
      this.lastLookSource = document.pointerLockElement === this.canvas ? 'mouse' : 'touch';
    }
  }
  setButton(name, v) {
    this.state[name] = v;
  }

  // ---- queries ----
  down(name) {
    return !!this.state[name];
  }
  pressed(name) {
    return this.state[name] && !this.prev[name];
  }
  released(name) {
    return !this.state[name] && this.prev[name];
  }
  /** Buffered press: true if `name` went down within the last `secs` seconds and hasn't been consumed. */
  pressedWithin(name, secs = 0.15) {
    return !this._consumed[name] && performance.now() / 1000 - this._pressT[name] <= secs;
  }
  consume(name) {
    this._consumed[name] = true;
  }

  /** Called at start of frame: resolve axes. */
  update() {
    const now = performance.now() / 1000;
    for (const b of BUTTONS) {
      if (this.state[b] && !this.prev[b]) {
        this._pressT[b] = now;
        this._consumed[b] = false;
      }
    }
    if (this.touchMove) {
      // response curve: radial power curve keeps the full range but gives fine control near the centre
      const x = this.touchMove.x,
        y = this.touchMove.y;
      this.moveRaw.x = x;
      this.moveRaw.y = y;
      const m = Math.min(1, Math.hypot(x, y));
      const k = m > 1e-4 ? Math.pow(m, this.moveCurve) / m : 0;
      this.move.x = x * k;
      this.move.y = y * k;
    } else {
      const k = this.keys;
      this.move.x = (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0);
      this.move.y = (k.has('KeyW') ? 1 : 0) - (k.has('KeyS') ? 1 : 0);
      const len = Math.hypot(this.move.x, this.move.y);
      if (len > 1) {
        this.move.x /= len;
        this.move.y /= len;
      }
      this.moveRaw.x = this.move.x;
      this.moveRaw.y = this.move.y;
    }
    this.vertical = (this.state.jump ? 1 : 0) - (this.state.descend ? 1 : 0);
  }

  /** Called at end of frame. */
  endFrame() {
    this.prev = { ...this.state };
    this.look.x = 0;
    this.look.y = 0;
  }
}

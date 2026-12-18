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
      if (document.pointerLockElement === this.canvas) this.addLook(e.movementX, e.movementY);
    });
  }

  // ---- setters used by touch controls ----
  setMove(x, y) {
    this.touchMove = x === null ? null : { x, y };
  }
  addLook(dx, dy) {
    this.look.x += dx;
    this.look.y += dy;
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

  /** Called at start of frame: resolve axes. */
  update() {
    if (this.touchMove) {
      this.move.x = this.touchMove.x;
      this.move.y = this.touchMove.y;
    } else {
      const k = this.keys;
      this.move.x = (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0);
      this.move.y = (k.has('KeyW') ? 1 : 0) - (k.has('KeyS') ? 1 : 0);
      const len = Math.hypot(this.move.x, this.move.y);
      if (len > 1) {
        this.move.x /= len;
        this.move.y /= len;
      }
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

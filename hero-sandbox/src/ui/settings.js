/**
 * Persistent player settings (localStorage, key 'heroSandbox.settings.v1' — keep it; old saves must keep loading).
 * index.html reads `quality` before boot to add ?q=.
 *   quality      null = let the device decide; otherwise 'low'|'medium'|'high'
 *   autoQuality  true = Perf may step quality down once when frames stay over budget (and persists it here)
 *   showFps      performance overlay (FPS, frame ms, draw calls) in the HUD
 */
const KEY = 'heroSandbox.settings.v1';

export const DEFAULTS = {
  quality: null, // null = auto
  autoQuality: true, // Perf.js may lower quality (and save it) on slow devices
  sensitivity: 1, // multiplier on CameraRig defaults
  invertY: false,
  volume: 0.8,
  haptics: true,
  showFps: false, // perf overlay, off by default
  lastHero: null,
};

export function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
    // pre-autoQuality saves: an explicit quality was the player's own pick, so don't auto-change it
    if (saved.quality && saved.autoQuality === undefined) saved.autoQuality = false;
    return { ...DEFAULTS, ...saved };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode */
  }
}

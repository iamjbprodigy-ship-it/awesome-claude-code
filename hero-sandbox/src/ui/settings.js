/** Persistent player settings (localStorage). index.html reads `quality` before boot to add ?q=. */
const KEY = 'heroSandbox.settings.v1';

export const DEFAULTS = {
  quality: null, // null = auto
  sensitivity: 1, // multiplier on CameraRig defaults
  invertY: false,
  volume: 0.8,
  musicVolume: 0.6,
  aimAssist: true, // touch only
  haptics: true,
  showFps: false,
  lastHero: null,
};

export function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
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

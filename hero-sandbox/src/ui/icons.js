/**
 * Inline SVG icon set (24x24, stroke = currentColor). Crisp at any DPR, no font/emoji dependency.
 *   icon(name, cls?)          -> '<svg ...>' string, or '' if unknown
 *   abilityIcon(id, fallback) -> SVG for a known ability id, else an escaped text glyph (emoji from the power set)
 */
const P = {
  jump: '<path d="M6 13l6-6 6 6M6 19l6-6 6 6"/>',
  descend: '<path d="M6 5l6 6 6-6M6 11l6 6 6-6"/>',
  sprint: '<path d="M4 6l6 6-6 6M12 6l6 6-6 6"/>',
  boost: '<path d="M4 6l6 6-6 6M12 6l6 6-6 6"/><path d="M20 5v14"/>',
  hand: '<path d="M8 13V6a1.5 1.5 0 013 0v5M11 10.5V4.5a1.5 1.5 0 013 0V11M14 10.5V6a1.5 1.5 0 013 0v7.5c0 3.8-2.6 6.5-6 6.5-2.4 0-3.8-1.2-5.1-3.1L3.9 14a1.6 1.6 0 012.5-1.9L8 13.8"/>',
  fly: '<path d="M12 21V5M7.5 9.5L12 5l4.5 4.5"/><path d="M2.5 15c3.6 0 6.8-1.4 9.5-4.3 2.7 2.9 5.9 4.3 9.5 4.3"/>',
  land: '<path d="M12 3v12M7.5 10.5L12 15l4.5-4.5"/><path d="M3.5 20.5h17"/>',
  pause: '<rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M10.3 2.8h3.4l.5 2.6 1.9.8 2.2-1.5 2.4 2.4-1.5 2.2.8 1.9 2.6.5v3.4l-2.6.5-.8 1.9 1.5 2.2-2.4 2.4-2.2-1.5-1.9.8-.5 2.6h-3.4l-.5-2.6-1.9-.8-2.2 1.5-2.4-2.4 1.5-2.2-.8-1.9-2.6-.5v-3.4l2.6-.5.8-1.9-1.5-2.2 2.4-2.4 2.2 1.5 1.9-.8z"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  building: '<path d="M5 21V4h9v17M14 9h5v12M3 21h18M8 7.5h3M8 11h3M8 14.5h3M16.5 12.5v.01M16.5 16v.01"/>',
  debris: '<path d="M3 20l2.5-5.5 5 1.2L12 20zM12.5 14l3.5-5 5 3.5-1.6 7.5h-4.2zM5 9.5l3-4.5 3.4 2.6L8.6 11z"/>',
  punch: '<path d="M7.5 10V8a1.5 1.5 0 013 0v2M10.5 9.5V7a1.5 1.5 0 013 0v2.5M13.5 9.5V7.6a1.5 1.5 0 013 0v2.2M16.5 10a1.5 1.5 0 013 0v4c0 3.3-2.4 6-5.8 6h-2.4C8.3 20 6 17.8 6 14.8V12.4A2.4 2.4 0 018.4 10H14v2.2a2.6 2.6 0 01-2.6 2.6"/><path d="M1.5 9h2.5M1 13h3M1.5 17h2.5"/>',
  heat: '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="2.6" fill="currentColor"/>',
  frost: '<path d="M12 2.5v19M3.8 7.2l16.4 9.6M3.8 16.8l16.4-9.6M9.2 4.2L12 6l2.8-1.8M9.2 19.8L12 18l2.8 1.8M4 10.8l2.6.9.4-3M20 13.2l-2.6-.9-.4 3M4 13.2l2.6-.9.4 3M20 10.8l-2.6.9-.4-3"/>',
  comet: '<circle cx="15.5" cy="8.5" r="4.2"/><path d="M12.3 11.7L3 21M9.6 9.4L4.5 14.5M14.6 14.4L9.5 19.5"/>',
  bolt: '<path d="M13.5 2L4.5 14h7l-1 8 9-12h-7z" fill="currentColor"/>',
  focus: '<path d="M6 3h12M6 21h12M7.5 3v3.2L12 12l-4.5 5.8V21M16.5 3v3.2L12 12l4.5 5.8V21"/>',
  vortex: '<path d="M11 12a1 1 0 012 0 2 2 0 01-4 0 3 3 0 016 0 4 4 0 01-8 0 5 5 0 0110 0"/>',
  smash: '<path d="M12 2.5v8M8 6.5l4 4 4-4"/><path d="M2.5 17.5l3.2-2.2 2.2 3 4.1-4.3 4.1 4.3 2.2-3 3.2 2.2M2.5 21h19"/>',
  clap: '<circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 000 8.4M16.2 7.8a6 6 0 010 8.4M4.9 4.9a10 10 0 000 14.2M19.1 4.9a10 10 0 010 14.2"/>',
  repulsor: '<circle cx="12" cy="12" r="4.2"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
  swarm: '<path d="M14 3.5c3.4 0 6.5 3.1 6.5 6.5L13 17.5 6.5 11z"/><circle cx="15.2" cy="8.8" r="1.5"/><path d="M8 10L4.5 11.2l2.2 2.2M14 16l-1.2 3.5-2.2-2.2M3.5 20.5l4-4"/>',
  aegis: '<path d="M12 2l8.6 5v10L12 22l-8.6-5V7z"/><path d="M12 7.2l4.2 2.4v4.8L12 16.8l-4.2-2.4V9.6z"/>',
  burst: '<path d="M12 2l2.4 6.2L21 7l-4.2 5L21 17l-6.6-1.2L12 22l-2.4-6.2L3 17l4.2-5L3 7l6.6 1.2z"/>',
  arrow: '<path d="M12 3l7 18-7-4.2L5 21z" fill="currentColor"/>',
  timer: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.6 2M9.5 2.5h5"/>',
  star: '<path d="M12 2.8l2.8 6 6.5.7-4.9 4.4 1.4 6.4L12 17l-5.8 3.3 1.4-6.4-4.9-4.4 6.5-.7z" fill="currentColor"/>',
  full: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  swap: '<path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5"/>',
  play: '<path d="M7 4.5v15l12.5-7.5z" fill="currentColor"/>',
};

// ability id (PowerSet.abilities[i].id) -> icon
const ABILITY = {
  punch: 'punch', blitz: 'punch', heat: 'heat', frost: 'frost', solar: 'comet',
  bolt: 'bolt', focus: 'focus', vortex: 'vortex',
  smash: 'smash', grab: 'hand', clap: 'clap', cataclysm: 'comet',
  repulsor: 'repulsor', swarm: 'swarm', aegis: 'aegis', overdrive: 'burst',
};

export function icon(name, cls = '') {
  const body = P[name];
  if (!body) return '';
  return `<svg class="hs-svg${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function abilityIcon(id, fallback) {
  const n = ABILITY[id];
  return n ? icon(n) : `<span class="hs-glyph">${esc(fallback ?? '•')}</span>`;
}

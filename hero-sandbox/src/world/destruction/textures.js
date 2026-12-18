import * as THREE from 'three';

/**
 * Procedural canvas textures. A facade tile = 4 bays × 4 floors (one window per cell),
 * repeated with RepeatWrapping. Walls are near-white so vertex colours (building colour,
 * scorch, ice, broken windows) tint them.
 */
const TILE = 256;
const N = 4;
const C = TILE / N;

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function canvas(w = TILE, h = TILE) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function noise(ctx, w, h, amount, r) {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (r() - 0.5) * amount;
    d[i] += n;
    d[i + 1] += n;
    d[i + 2] += n;
  }
  ctx.putImageData(img, 0, 0);
}

/** Window rect inside one cell for a style: [x0, y0, w, h] in 0..1 cell units (y down). */
const WINDOW = {
  glass: [0.04, 0.06, 0.92, 0.86],
  concrete: [0.18, 0.2, 0.64, 0.5],
  brick: [0.28, 0.18, 0.44, 0.56],
  industrial: [0.08, 0.3, 0.84, 0.3],
};

function drawFacade(style, seed) {
  const r = rng(seed);
  const map = canvas();
  const emi = canvas();
  const g = map.getContext('2d');
  const e = emi.getContext('2d');
  g.fillStyle = style === 'glass' ? '#c9d2d8' : '#ececea';
  g.fillRect(0, 0, TILE, TILE);
  e.fillStyle = '#000';
  e.fillRect(0, 0, TILE, TILE);

  if (style === 'brick') {
    g.strokeStyle = 'rgba(90,60,50,0.35)';
    g.lineWidth = 1;
    for (let y = 0; y < TILE; y += 8) {
      g.beginPath();
      g.moveTo(0, y + 0.5);
      g.lineTo(TILE, y + 0.5);
      g.stroke();
      for (let x = (y / 8) % 2 ? 0 : 8; x < TILE; x += 16) {
        g.beginPath();
        g.moveTo(x + 0.5, y);
        g.lineTo(x + 0.5, y + 8);
        g.stroke();
      }
    }
  } else if (style === 'industrial') {
    g.fillStyle = 'rgba(0,0,0,0.08)';
    for (let x = 0; x < TILE; x += 6) g.fillRect(x, 0, 2, TILE);
  } else if (style === 'concrete') {
    // spandrel band per floor
    g.fillStyle = 'rgba(0,0,0,0.07)';
    for (let j = 0; j < N; j++) g.fillRect(0, j * C + C * 0.78, TILE, C * 0.1);
  }

  const [wx, wy, ww, wh] = WINDOW[style] ?? WINDOW.concrete;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = i * C + wx * C,
        y = j * C + wy * C,
        w = ww * C,
        h = wh * C;
      // glass with a sky reflection gradient
      const grd = g.createLinearGradient(x, y, x + w, y + h);
      const tint = style === 'glass' ? [40, 70, 92] : [38, 52, 66];
      const k = 0.8 + r() * 0.4;
      grd.addColorStop(0, `rgb(${tint[0] * k + 40},${tint[1] * k + 50},${tint[2] * k + 60})`);
      grd.addColorStop(1, `rgb(${tint[0] * k},${tint[1] * k},${tint[2] * k})`);
      g.fillStyle = grd;
      g.fillRect(x, y, w, h);
      // mullions
      g.fillStyle = style === 'glass' ? 'rgba(200,210,220,0.6)' : 'rgba(230,230,230,0.8)';
      g.fillRect(x + w / 2 - 1, y, 2, h);
      if (style !== 'glass') {
        g.fillStyle = 'rgba(255,255,255,0.9)';
        g.fillRect(x - 2, y + h, w + 4, 3); // sill
      }
      // lit windows at night
      if (r() < 0.38) {
        const warm = r();
        e.fillStyle = warm < 0.7 ? `rgb(255,${200 + r() * 40},${120 + r() * 50})` : 'rgb(190,215,255)';
        e.fillRect(x + 1, y + 1, w - 2, h - 2);
        e.fillStyle = 'rgba(0,0,0,0.35)';
        e.fillRect(x + w / 2 - 1, y, 2, h);
      }
    }
  }
  noise(g, TILE, TILE, 14, r);
  return { map, emi };
}

function tex(c, srgb = true) {
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Facade material for a style (shared by all buildings of that style). */
export function createFacadeMaterial(style) {
  const seed = { glass: 11, concrete: 23, brick: 37, industrial: 51 }[style] ?? 7;
  const { map, emi } = drawFacade(style, seed);
  const m = new THREE.MeshStandardMaterial({
    map: tex(map),
    emissiveMap: tex(emi),
    emissive: 0xffffff,
    emissiveIntensity: 0,
    vertexColors: true,
    roughness: style === 'glass' ? 0.35 : 0.85,
    metalness: style === 'glass' ? 0.35 : 0.05,
  });
  m.name = 'facade-' + style;
  return m;
}

/** Rough concrete for roofs, broken interiors, debris and rubble. */
export function createConcreteTexture() {
  const c = canvas(64, 64);
  const g = c.getContext('2d');
  g.fillStyle = '#d8d6d0';
  g.fillRect(0, 0, 64, 64);
  const r = rng(99);
  for (let i = 0; i < 90; i++) {
    g.fillStyle = `rgba(${r() < 0.5 ? '0,0,0' : '255,255,255'},${0.05 + r() * 0.12})`;
    const s = 1 + r() * 5;
    g.fillRect(r() * 64, r() * 64, s, s);
  }
  // rebar hints
  g.strokeStyle = 'rgba(90,60,40,0.35)';
  g.beginPath();
  g.moveTo(0, 20 + r() * 20);
  g.lineTo(64, 20 + r() * 20);
  g.stroke();
  noise(g, 64, 64, 30, r);
  return tex(c);
}

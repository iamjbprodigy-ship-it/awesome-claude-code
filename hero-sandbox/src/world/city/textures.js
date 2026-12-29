import * as THREE from 'three';
import { makeRng } from './rng.js';

/** Procedural canvas textures (no external assets). */

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d')];
}

function speckle(ctx, w, h, n, rng, colors, size = 1) {
  for (let i = 0; i < n; i++) {
    ctx.fillStyle = colors[(rng() * colors.length) | 0];
    const s = size * (0.5 + rng());
    ctx.fillRect(rng() * w, rng() * h, s, s);
  }
}

function finish(c, { repeat = true, aniso = 1, srgb = true } = {}) {
  const t = new THREE.CanvasTexture(c);
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = aniso;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}

/**
 * Road atlas: 4 columns, each tileable along v (one tile = ROAD_TILE metres of road).
 *   col 0: 2-lane street   (double yellow centre, solid white lane edges, parking strips)
 *   col 1: 4-lane avenue   (double yellow, dashed white lane dividers, solid edges)
 *   col 2: zebra crosswalk (bars run along v)
 *   col 3: plain asphalt   (intersections)
 */
export const ROAD_TILE = 12;
export function roadAtlas(q, aniso) {
  const W = q === 'low' ? 512 : 1024, H = q === 'low' ? 256 : 512;
  const cw = W / 4;
  const [c, ctx] = canvas(W, H);
  const rng = makeRng(7);
  ctx.fillStyle = '#3b3d41';
  ctx.fillRect(0, 0, W, H);
  speckle(ctx, W, H, W * H * 0.06, rng, ['#34363a', '#44464a', '#2f3134', '#4a4b4e', '#3f4044'], 1.2);
  // tyre wear darkening
  const wear = (col, us) => {
    for (const u of us) {
      const g = ctx.createLinearGradient(col * cw + (u - 0.06) * cw, 0, col * cw + (u + 0.06) * cw, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, 'rgba(10,10,12,0.22)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(col * cw + (u - 0.06) * cw, 0, 0.12 * cw, H);
    }
  };
  wear(0, [0.36, 0.64]);
  wear(1, [0.24, 0.41, 0.59, 0.76]);
  const line = (col, u, wM, roadW, color, dashed) => {
    const px = (wM / roadW) * cw;
    ctx.fillStyle = color;
    const x = col * cw + u * cw - px / 2;
    if (!dashed) ctx.fillRect(x, 0, Math.max(px, 1.5), H);
    else ctx.fillRect(x, H * 0.05, Math.max(px, 1.5), H * 0.25); // 3 m dash, 9 m gap
  };
  const Y = '#e0b43a', Wt = '#e8e8e2';
  // 2-lane street, 12 m: lanes +-3.5 m
  line(0, 0.5 - 0.12 / 12, 0.12, 12, Y);
  line(0, 0.5 + 0.12 / 12, 0.12, 12, Y);
  line(0, 0.5 - 3.5 / 12, 0.14, 12, Wt);
  line(0, 0.5 + 3.5 / 12, 0.14, 12, Wt);
  // 4-lane avenue, 20 m: lanes 3.5 m each, edges at +-7 m
  line(1, 0.5 - 0.12 / 20, 0.14, 20, Y);
  line(1, 0.5 + 0.12 / 20, 0.14, 20, Y);
  line(1, 0.5 - 3.5 / 20, 0.14, 20, Wt, true);
  line(1, 0.5 + 3.5 / 20, 0.14, 20, Wt, true);
  line(1, 0.5 - 7 / 20, 0.16, 20, Wt);
  line(1, 0.5 + 7 / 20, 0.16, 20, Wt);
  // crosswalk bars
  ctx.fillStyle = Wt;
  const bars = 9;
  for (let i = 0; i < bars; i++) {
    const u0 = 0.06 + (i / bars) * 0.88;
    ctx.fillRect(2 * cw + u0 * cw, 0, (0.88 / bars) * 0.55 * cw, H);
  }
  // a little grime over the paint
  speckle(ctx, W, H, W * H * 0.012, rng, ['rgba(40,40,44,0.6)', 'rgba(70,70,74,0.5)'], 1.5);
  const t = finish(c, { aniso });
  if (q !== 'low') t.userData.surface = roadSurface(q, W, H, aniso);
  return t;
}

/**
 * Packed surface map matching the road atlas layout (linear, not sRGB):
 *   R = puddle mask (1 = low spot that pools first when wet), G = roughness, B = 0 (metalness).
 * Half resolution on medium (<= 512), full atlas resolution on high (<= 1024).
 */
function roadSurface(q, W0, H0, aniso) {
  const k = q === 'high' ? 1 : 0.5;
  const W = Math.min(1024, W0 * k), H = Math.min(512, H0 * k);
  const cw = W / 4;
  const [c, ctx] = canvas(W, H);
  const rng = makeRng(29);
  ctx.fillStyle = 'rgb(0,224,0)'; // asphalt ~0.88
  ctx.fillRect(0, 0, W, H);
  speckle(ctx, W, H, W * H * 0.04, rng, ['rgb(0,200,0)', 'rgb(0,236,0)', 'rgb(0,214,0)', 'rgb(0,244,0)'], 1.2);
  // painted lines are smoother (same geometry as the colour atlas)
  const paint = 'rgb(0,158,0)';
  const line = (col, u, wM, roadW, dashed) => {
    const px = Math.max((wM / roadW) * cw, 1.5);
    ctx.fillStyle = paint;
    const x = col * cw + u * cw - px / 2;
    if (!dashed) ctx.fillRect(x, 0, px, H);
    else ctx.fillRect(x, H * 0.05, px, H * 0.25);
  };
  for (const u of [0.5 - 0.12 / 12, 0.5 + 0.12 / 12, 0.5 - 3.5 / 12, 0.5 + 3.5 / 12]) line(0, u, 0.14, 12);
  for (const u of [0.5 - 0.12 / 20, 0.5 + 0.12 / 20, 0.5 - 7 / 20, 0.5 + 7 / 20]) line(1, u, 0.16, 20);
  for (const u of [0.5 - 3.5 / 20, 0.5 + 3.5 / 20]) line(1, u, 0.14, 20, true);
  ctx.fillStyle = paint;
  for (let i = 0; i < 9; i++) ctx.fillRect(2 * cw + (0.06 + (i / 9) * 0.88) * cw, 0, (0.88 / 9) * 0.55 * cw, H);

  // puddles: added into R only ('lighter' blending), clipped per atlas column, wrapped along v
  ctx.globalCompositeOperation = 'lighter';
  const blob = (col, u, v, ru, rv, a) => {
    for (const oy of [-H, 0, H]) {
      const x = col * cw + u * cw, y = v * H + oy;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(ru * cw, rv * H);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      g.addColorStop(0, `rgba(255,0,0,${a})`);
      g.addColorStop(0.6, `rgba(255,0,0,${a * 0.55})`);
      g.addColorStop(1, 'rgba(255,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }
  };
  const ruts = [[0.36, 0.64], [0.24, 0.41, 0.59, 0.76], [], []];
  for (let col = 0; col < 4; col++) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(col * cw, 0, cw, H);
    ctx.clip();
    // gutters along both curbs collect water first (cols 0/1)
    if (col < 2) {
      for (const u of [0.035, 0.965]) {
        const g = ctx.createLinearGradient(col * cw + (u - 0.05) * cw, 0, col * cw + (u + 0.05) * cw, 0);
        g.addColorStop(0, 'rgba(255,0,0,0)');
        g.addColorStop(0.5, 'rgba(255,0,0,0.45)');
        g.addColorStop(1, 'rgba(255,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(col * cw + (u - 0.05) * cw, 0, 0.1 * cw, H);
      }
    }
    // tyre ruts: shallow, long
    for (const u of ruts[col]) {
      const g = ctx.createLinearGradient(col * cw + (u - 0.05) * cw, 0, col * cw + (u + 0.05) * cw, 0);
      g.addColorStop(0, 'rgba(255,0,0,0)');
      g.addColorStop(0.5, 'rgba(255,0,0,0.22)');
      g.addColorStop(1, 'rgba(255,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(col * cw + (u - 0.05) * cw, 0, 0.1 * cw, H);
    }
    // scattered puddles
    const n = col === 3 ? 7 : 5;
    for (let i = 0; i < n; i++) {
      const u = rng.range(0.08, 0.92), v = rng();
      blob(col, u, v, rng.range(0.05, 0.16), rng.range(0.05, 0.16), rng.range(0.45, 0.9));
      if (rng() < 0.6) blob(col, u + rng.range(-0.06, 0.06), v + rng.range(-0.06, 0.06), rng.range(0.03, 0.08), rng.range(0.03, 0.08), rng.range(0.3, 0.6));
    }
    ctx.restore();
  }
  ctx.globalCompositeOperation = 'source-over';
  breakUpPuddles(ctx, W, H, rng);
  return finish(c, { aniso, srgb: false });
}

/** Multiplies the puddle channel (R) by two octaves of value noise, so pools get ragged shores. */
function breakUpPuddles(ctx, W, H, rng) {
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const G = 64;
  const grid = Float32Array.from({ length: G * G }, () => rng());
  const at = (x, y) => {
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const sx = x - x0, sy = y - y0;
    const fx = sx * sx * (3 - 2 * sx), fy = sy * sy * (3 - 2 * sy);
    const g = (i, j) => grid[((j % G) * G) + (i % G)];
    const a = g(x0, y0) + (g(x0 + 1, y0) - g(x0, y0)) * fx;
    const b = g(x0, y0 + 1) + (g(x0 + 1, y0 + 1) - g(x0, y0 + 1)) * fx;
    return a + (b - a) * fy;
  };
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (!d[i]) continue;
      // whole grid cells per tile height, so the mask still wraps along v
      const n = 0.65 * at((x / H) * 16, (y / H) * 16) + 0.35 * at((x / H) * 64, (y / H) * 64);
      d[i] = Math.min(255, d[i] * Math.max(0, n * 2.4 - 0.2));
    }
  ctx.putImageData(img, 0, 0);
}

function pavingSurface(q, S0, n, aniso) {
  const S = Math.min(q === 'high' ? 1024 : 512, S0);
  const s = S / n;
  const [c, ctx] = canvas(S, S);
  const rng = makeRng(31);
  ctx.fillStyle = 'rgb(0,207,0)'; // ~0.81
  ctx.fillRect(0, 0, S, S);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      ctx.fillStyle = `rgb(0,${(190 + rng() * 40) | 0},0)`;
      ctx.fillRect(i * s + 1, j * s + 1, s - 2, s - 2);
    }
  // joints: rough, and hold water
  ctx.strokeStyle = 'rgb(90,245,0)';
  ctx.lineWidth = Math.max(1, S / 512) * 2;
  for (let i = 0; i <= n; i++) {
    ctx.beginPath(); ctx.moveTo(i * s, 0); ctx.lineTo(i * s, S); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i * s); ctx.lineTo(S, i * s); ctx.stroke();
  }
  // sunken slabs / shallow puddles (kept inside the tile so it stays seamless)
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 6; i++) {
    const r = S * rng.range(0.04, 0.1);
    const x = rng.range(r, S - r), y = rng.range(r, S - r);
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(255,0,0,${rng.range(0.5, 0.85).toFixed(2)})`);
    g.addColorStop(1, 'rgba(255,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  ctx.globalCompositeOperation = 'source-over';
  breakUpPuddles(ctx, S, S, rng);
  return finish(c, { aniso, srgb: false });
}

/** Sidewalk paving: 1 tile = 8 m. Light concrete slabs with joints. Tinted by vertex color. */
export const PAVE_TILE = 8;
export function pavingTexture(q, aniso) {
  const S = q === 'low' ? 256 : 512;
  const [c, ctx] = canvas(S, S);
  const rng = makeRng(11);
  ctx.fillStyle = '#d4d2cc';
  ctx.fillRect(0, 0, S, S);
  speckle(ctx, S, S, S * S * 0.05, rng, ['#cac8c2', '#dedcd6', '#c4c2bc', '#d9d7d0'], 1.4);
  // slab variation
  const n = 8, s = S / n; // 1 m slabs
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      ctx.fillStyle = `rgba(${rng() < 0.5 ? '255,255,255' : '0,0,0'},${(rng() * 0.05).toFixed(3)})`;
      ctx.fillRect(i * s, j * s, s, s);
    }
  ctx.strokeStyle = 'rgba(90,88,84,0.55)';
  ctx.lineWidth = Math.max(1, S / 512) * 1.5;
  for (let i = 0; i <= n; i++) {
    ctx.beginPath(); ctx.moveTo(i * s, 0); ctx.lineTo(i * s, S); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i * s); ctx.lineTo(S, i * s); ctx.stroke();
  }
  // stains
  for (let i = 0; i < 18; i++) {
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, 'rgba(60,58,52,0.12)');
    g.addColorStop(1, 'rgba(60,58,52,0)');
    ctx.save();
    ctx.translate(rng() * S, rng() * S);
    ctx.scale(10 + rng() * 40, 10 + rng() * 40);
    ctx.fillStyle = g;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }
  const t = finish(c, { aniso });
  if (q !== 'low') t.userData.surface = pavingSurface(q, S, n, aniso);
  return t;
}

/** Grass: 1 tile = 10 m. */
export const GRASS_TILE = 10;
export function grassTexture(q, aniso) {
  const S = q === 'low' ? 128 : 256;
  const [c, ctx] = canvas(S, S);
  const rng = makeRng(13);
  ctx.fillStyle = '#5d7d3c';
  ctx.fillRect(0, 0, S, S);
  for (let i = 0; i < 30; i++) {
    ctx.fillStyle = `rgba(${rng() < 0.5 ? '90,120,50' : '70,95,40'},0.35)`;
    ctx.beginPath();
    ctx.arc(rng() * S, rng() * S, 6 + rng() * 28, 0, Math.PI * 2);
    ctx.fill();
  }
  speckle(ctx, S, S, S * S * 0.25, rng, ['#4f6e30', '#6a8c45', '#577735', '#7a9a50', '#486629'], 1.2);
  return finish(c, { aniso });
}

/** Distant facade with windows (diffuse) + matching lit-window emissive map. 1 tile = 3 windows x 4 floors. */
export function facadeTextures() {
  const S = 128;
  const [c, ctx] = canvas(S, S);
  const [e, ectx] = canvas(S, S);
  const rng = makeRng(17);
  ctx.fillStyle = '#9a9a9a';
  ctx.fillRect(0, 0, S, S);
  ectx.fillStyle = '#000';
  ectx.fillRect(0, 0, S, S);
  const cols = 3, rows = 4, cw = S / cols, rh = S / rows;
  for (let i = 0; i < cols; i++)
    for (let j = 0; j < rows; j++) {
      const x = i * cw + cw * 0.18, y = j * rh + rh * 0.22, w = cw * 0.64, h = rh * 0.56;
      ctx.fillStyle = '#3a4350';
      ctx.fillRect(x, y, w, h);
      if (rng() < 0.45) {
        const warm = rng() < 0.75;
        ectx.fillStyle = warm ? `rgb(255,${190 + ((rng() * 40) | 0)},120)` : 'rgb(170,200,255)';
        ectx.fillRect(x, y, w, h);
      }
    }
  // pixel (1,1) is wall/unlit: used for roofs
  return { map: finish(c, { aniso: 1 }), emissive: finish(e, { aniso: 1 }) };
}

/**
 * Ground decal atlas (2 x 1, transparent): left = scorch (soot blobs + blast rays),
 * right = crater (dark pit, radial cracks, grit). Edges fade to alpha 0 so the halves never bleed.
 * size = height in px (128 on low, 256 otherwise).
 */
export function decalAtlas(size = 256) {
  const S = size;
  const [c, ctx] = canvas(S * 2, S);
  const rng = makeRng(43);
  const R = S * 0.46;
  const radial = (x, y, r, stops) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    for (const [o, col] of stops) g.addColorStop(o, col);
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  };

  // ---- scorch
  let cx = S / 2, cy = S / 2;
  radial(cx, cy, R, [[0, 'rgba(14,11,8,0.85)'], [0.45, 'rgba(18,14,10,0.6)'], [1, 'rgba(18,14,10,0)']]);
  for (let i = 0; i < 18; i++) {
    const a = rng() * Math.PI * 2, d = rng.range(0.1, 0.55) * R;
    const r = Math.min(rng.range(0.12, 0.3) * R, R * 0.95 - d);
    radial(cx + Math.cos(a) * d, cy + Math.sin(a) * d, r, [[0, `rgba(20,16,12,${rng.range(0.2, 0.4).toFixed(2)})`], [1, 'rgba(20,16,12,0)']]);
  }
  for (let i = 0; i < 16; i++) {
    const a = rng() * Math.PI * 2, len = rng.range(0.55, 0.95) * R, wd = rng.range(0.02, 0.06) * R;
    const tx = cx + Math.cos(a) * len, ty = cy + Math.sin(a) * len;
    const g = ctx.createLinearGradient(cx, cy, tx, ty);
    g.addColorStop(0, 'rgba(10,8,6,0.55)');
    g.addColorStop(1, 'rgba(10,8,6,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(cx - Math.sin(a) * wd, cy + Math.cos(a) * wd);
    ctx.lineTo(tx, ty);
    ctx.lineTo(cx + Math.sin(a) * wd, cy - Math.cos(a) * wd);
    ctx.closePath();
    ctx.fill();
  }
  radial(cx, cy, R * 0.22, [[0, 'rgba(5,4,3,0.7)'], [1, 'rgba(5,4,3,0)']]);
  for (let i = 0; i < 90; i++) {
    const a = rng() * Math.PI * 2, d = Math.sqrt(rng()) * R * 0.6;
    ctx.fillStyle = `rgba(${rng() < 0.5 ? '95,92,86' : '8,6,5'},${rng.range(0.2, 0.45).toFixed(2)})`;
    const s = rng.range(0.6, 2) * (S / 256);
    ctx.fillRect(cx + Math.cos(a) * d, cy + Math.sin(a) * d, s, s);
  }

  // ---- crater
  cx = S * 1.5;
  radial(cx, cy, R, [[0, 'rgba(22,19,16,0.8)'], [0.3, 'rgba(30,26,22,0.85)'], [0.5, 'rgba(34,30,26,0.45)'], [1, 'rgba(34,30,26,0)']]);
  radial(cx, cy, R * 0.32, [[0, 'rgba(6,5,4,0.75)'], [1, 'rgba(6,5,4,0)']]);
  ctx.lineCap = 'round';
  for (let i = 0; i < 10; i++) {
    let a = rng() * Math.PI * 2, d = R * 0.22;
    let x = cx + Math.cos(a) * d, y = cy + Math.sin(a) * d;
    const end = rng.range(0.65, 0.95) * R;
    let w = rng.range(1.5, 3) * (S / 256);
    while (d < end) {
      const step = rng.range(0.05, 0.1) * R;
      a += rng.range(-0.35, 0.35);
      d += step;
      const nx = cx + Math.cos(a) * d, ny = cy + Math.sin(a) * d;
      ctx.strokeStyle = `rgba(8,6,5,${(0.85 * (1 - d / end) + 0.1).toFixed(2)})`;
      ctx.lineWidth = Math.max(0.6, w);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(nx, ny);
      ctx.stroke();
      x = nx;
      y = ny;
      w *= 0.85;
    }
  }
  for (let i = 0; i < 140; i++) {
    const a = rng() * Math.PI * 2, d = Math.sqrt(rng()) * R * 0.8;
    ctx.fillStyle = `rgba(${rng() < 0.4 ? '120,116,108' : '12,10,8'},${rng.range(0.25, 0.55).toFixed(2)})`;
    const s = rng.range(0.8, 2.6) * (S / 256);
    ctx.fillRect(cx + Math.cos(a) * d, cy + Math.sin(a) * d, s, s);
  }
  return finish(c, { repeat: false, aniso: 2 });
}

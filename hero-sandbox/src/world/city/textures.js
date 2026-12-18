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
  return finish(c, { aniso });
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
  return finish(c, { aniso });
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

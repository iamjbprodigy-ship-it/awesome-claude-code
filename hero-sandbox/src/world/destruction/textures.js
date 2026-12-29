import * as THREE from 'three';

/**
 * Procedural canvas textures. A facade tile = 4 bays × 4 floors (one window per cell),
 * repeated with RepeatWrapping. Walls are near-white so vertex colours (building colour,
 * scorch, ice, broken windows) tint them.
 *
 * Each facade gets four maps drawn from the same layout:
 *   map          albedo (with baked grime streaks and edge wear)
 *   emissiveMap  lit windows (Destruction drives emissiveIntensity from nightFactor)
 *   roughnessMap packed: G = roughness, B = metalness (also bound as metalnessMap)
 *   normalMap    tangent-space normals from a height field (frames, seams, pores, brick)
 * Glass is smooth and a little metallic so it reflects scene.environment (set by the sky).
 * The material also darkens towards the base of a facade (world height) and reacts to
 * surfaceUniforms.uWet (written by Surfaces from game.weather.wet).
 */
const BASE_TILE = 256;
const N = 4;

/** Shared uniforms written by Surfaces (one object, so every patched material follows). */
export const surfaceUniforms = {
  uWet: { value: 0 },
};

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function canvas(w = BASE_TILE, h = BASE_TILE) {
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

/**
 * Height canvas (grey, R channel) -> tangent-space normal map canvas. Wraps at the edges so the
 * tile stays seamless. `strength` = normal tilt per unit of height difference (0..255 scale).
 */
export function heightToNormal(hc, strength = 2) {
  const w = hc.width,
    h = hc.height;
  const src = hc.getContext('2d').getImageData(0, 0, w, h).data;
  const out = canvas(w, h);
  const octx = out.getContext('2d');
  const img = octx.createImageData(w, h);
  const d = img.data;
  if (!src || !d || src.length < w * h * 4 || d.length < w * h * 4) return out; // headless stub
  const k = strength / 255;
  for (let y = 0; y < h; y++) {
    const ym = ((y - 1 + h) % h) * w,
      yp = ((y + 1) % h) * w,
      y0 = y * w;
    for (let x = 0; x < w; x++) {
      const xm = (x - 1 + w) % w,
        xp = (x + 1) % w;
      const dx = (src[(y0 + xp) * 4] - src[(y0 + xm) * 4]) * k;
      const dy = (src[(yp + x) * 4] - src[(ym + x) * 4]) * k;
      // canvas y runs down, texture v runs up (flipY) -> +dy
      const nx = -dx,
        ny = dy;
      const il = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      const i = (y0 + x) * 4;
      d[i] = (nx * il * 0.5 + 0.5) * 255;
      d[i + 1] = (ny * il * 0.5 + 0.5) * 255;
      d[i + 2] = (il * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

/** Window rect inside one cell for a style: [x0, y0, w, h] in 0..1 cell units (y down). */
const WINDOW = {
  glass: [0.04, 0.06, 0.92, 0.86],
  concrete: [0.18, 0.2, 0.64, 0.5],
  brick: [0.28, 0.18, 0.44, 0.56],
  industrial: [0.08, 0.3, 0.84, 0.3],
};

/**
 * Per-style surface parameters (0..1). wallR/wallM = wall roughness/metalness, glassR/glassM = window,
 * frameR/frameM = mullions + sills, grime = streak amount, wear = chipped edge amount.
 */
const SURF = {
  glass: { wallR: 0.32, wallM: 0.7, glassR: 0.05, glassM: 0.78, frameR: 0.38, frameM: 0.75, grime: 0.35, wear: 0.15 },
  concrete: { wallR: 0.9, wallM: 0.0, glassR: 0.07, glassM: 0.25, frameR: 0.55, frameM: 0.35, grime: 1.0, wear: 0.7 },
  brick: { wallR: 0.94, wallM: 0.0, glassR: 0.08, glassM: 0.22, frameR: 0.8, frameM: 0.0, grime: 0.8, wear: 0.9 },
  industrial: { wallR: 0.58, wallM: 0.5, glassR: 0.1, glassM: 0.25, frameR: 0.6, frameM: 0.45, grime: 1.2, wear: 0.5 },
};

const grey = (v) => {
  const c = Math.max(0, Math.min(255, Math.round(v)));
  return `rgb(${c},${c},${c})`;
};
/** roughness/metalness canvas colour: G = roughness, B = metalness (three's packing). */
const rm = (r, m) => `rgb(0,${Math.round(Math.min(1, r) * 255)},${Math.round(Math.min(1, m) * 255)})`;

/**
 * Photo wall surfaces (public/assets/surfaces), set by Surfaces once they have loaded; until then (or if
 * loading fails) the walls are drawn procedurally. `reps` = photo repeats across one 4 x 4 tile (integer,
 * so the tile stays seamless); normal/rough are optional.
 */
const photos = {};
const PHOTO_REPS = { brick: 6, concrete: 4, industrial: 4 };
export function setFacadePhoto(style, maps) {
  photos[style] = maps;
}

function tileImage(ctx, img, S, reps) {
  const s = S / reps;
  for (let y = 0; y < reps; y++) for (let x = 0; x < reps; x++) ctx.drawImage(img, x * s, y * s, s, s);
}

/** Adds the photo normal to the wall (outside windows) and gives every pane its own slight tilt. */
function finishNormals(nrm, style, photoNormal, reps, r) {
  const S = nrm.width;
  const C = S / N;
  const [wx, wy, ww, wh] = WINDOW[style] ?? WINDOW.concrete;
  const ctx = nrm.getContext('2d');
  if (photoNormal) {
    const pc = canvas(S, S);
    const pg = pc.getContext('2d');
    tileImage(pg, photoNormal, S, reps);
    pg.fillStyle = 'rgb(128,128,255)';
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) pg.fillRect((i + wx) * C, (j + wy) * C, ww * C, wh * C);
    const a = ctx.getImageData(0, 0, S, S);
    const b = pg.getImageData(0, 0, S, S).data;
    const d = a.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] += b[i] - 128;
      d[i + 1] += b[i + 1] - 128;
    }
    ctx.putImageData(a, 0, 0);
  }
  const tilt = style === 'glass' ? 7 : 4;
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      ctx.fillStyle = `rgb(${Math.round(128 + (r() - 0.5) * tilt)},${Math.round(128 + (r() - 0.5) * tilt)},255)`;
      const inset = 4 * (S / 256);
      ctx.fillRect((i + wx) * C + inset, (j + wy) * C + inset, ww * C - 2 * inset, wh * C - 2 * inset);
    }
}

function drawFacade(style, seed, S = BASE_TILE) {
  const r = rng(seed);
  const P = SURF[style] ?? SURF.concrete;
  const C = S / N;
  const px = S / 256; // pixel scale relative to the base tile
  const map = canvas(S, S);
  const emi = canvas(S, S);
  const hgt = canvas(S, S);
  const rgh = canvas(S, S);
  const g = map.getContext('2d');
  const e = emi.getContext('2d');
  const h = hgt.getContext('2d');
  const q = rgh.getContext('2d');
  g.fillStyle = style === 'glass' ? '#c9d2d8' : '#ececea';
  g.fillRect(0, 0, S, S);
  e.fillStyle = '#000';
  e.fillRect(0, 0, S, S);
  h.fillStyle = grey(128);
  h.fillRect(0, 0, S, S);
  q.fillStyle = rm(P.wallR, P.wallM);
  q.fillRect(0, 0, S, S);

  // ---------------------------------------------------------------- wall surface
  const photo = photos[style];
  const reps = PHOTO_REPS[style] ?? 4;
  if (photo?.color) {
    tileImage(g, photo.color, S, reps);
    if (photo.rough) {
      q.globalCompositeOperation = 'multiply';
      q.globalAlpha = 0.45;
      tileImage(q, photo.rough, S, reps);
      q.globalCompositeOperation = 'source-over';
      q.globalAlpha = 1;
    }
  }
  if (style === 'brick' && !photo?.color) {
    const bh = 8 * px,
      bw = 16 * px;
    // individual brick tone + height variation
    for (let y = 0, row = 0; y < S; y += bh, row++) {
      for (let x = row % 2 ? -bw / 2 : 0; x < S; x += bw) {
        g.fillStyle = `rgba(${r() < 0.5 ? '120,70,55' : '255,240,230'},${0.04 + r() * 0.1})`;
        g.fillRect(x, y, bw, bh);
        h.fillStyle = grey(150 + r() * 25);
        h.fillRect(x + px, y + px, bw - 2 * px, bh - 2 * px);
      }
    }
    g.strokeStyle = 'rgba(90,60,50,0.35)';
    h.strokeStyle = grey(70);
    q.strokeStyle = rm(1, 0);
    const passes = [
      [g, px],
      [h, 1.5 * px],
      [q, px],
    ];
    for (const [ctx, lw] of passes) {
      ctx.lineWidth = lw;
      for (let y = 0, row = 0; y < S; y += bh, row++) {
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(S, y + 0.5);
        ctx.stroke();
        for (let x = row % 2 ? bw / 2 : 0; x < S; x += bw) {
          ctx.beginPath();
          ctx.moveTo(x + 0.5, y);
          ctx.lineTo(x + 0.5, y + bh);
          ctx.stroke();
        }
      }
    }
  } else if (style === 'industrial') {
    // corrugated metal cladding: ribs every 6 px (base scale)
    const pitch = 6 * px;
    for (let x = 0; !photo?.color && x < S; x += pitch) {
      g.fillStyle = 'rgba(0,0,0,0.08)';
      g.fillRect(x, 0, 2 * px, S);
      h.fillStyle = grey(150);
      h.fillRect(x + pitch * 0.12, 0, pitch * 0.76, S);
      h.fillStyle = grey(178);
      h.fillRect(x + pitch * 0.3, 0, pitch * 0.4, S);
    }
    // horizontal sheet laps each floor
    for (let j = 0; j < N; j++) {
      const y = j * C;
      g.fillStyle = 'rgba(0,0,0,0.12)';
      g.fillRect(0, y, S, 2 * px);
      h.fillStyle = grey(90);
      h.fillRect(0, y, S, 2 * px);
    }
    // rust patches (rougher, less metallic)
    for (let i = 0; i < 10; i++) {
      const x = r() * S,
        y = r() * S,
        rad = (6 + r() * 18) * px;
      const gr = g.createRadialGradient(x, y, 0, x, y, rad);
      gr.addColorStop(0, `rgba(120,70,40,${0.12 + r() * 0.12})`);
      gr.addColorStop(1, 'rgba(120,70,40,0)');
      g.fillStyle = gr;
      g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
      q.globalAlpha = 0.5;
      q.fillStyle = rm(0.85, 0.15);
      q.beginPath();
      q.arc(x, y, rad * 0.6, 0, Math.PI * 2);
      q.fill();
      q.globalAlpha = 1;
    }
  } else if (style === 'concrete') {
    // precast panels: a seam at every bay and floor, a spandrel band per floor
    g.fillStyle = 'rgba(0,0,0,0.07)';
    h.fillStyle = grey(140);
    for (let j = 0; j < N; j++) {
      g.fillRect(0, j * C + C * 0.78, S, C * 0.1);
      h.fillRect(0, j * C + C * 0.78, S, C * 0.1);
    }
    g.fillStyle = 'rgba(0,0,0,0.16)';
    h.fillStyle = grey(70);
    for (let i = 0; i < N; i++) {
      g.fillRect(i * C, 0, 1.5 * px, S);
      h.fillRect(i * C, 0, 1.5 * px, S);
      g.fillRect(0, i * C, S, 1.5 * px);
      h.fillRect(0, i * C, S, 1.5 * px);
    }
    // pores: small dark pits in albedo + height
    const pores = photo?.color ? 0 : 260 * px * px;
    for (let i = 0; i < pores; i++) {
      const x = r() * S,
        y = r() * S,
        s = (0.6 + r() * 1.6) * px;
      g.fillStyle = `rgba(0,0,0,${0.08 + r() * 0.12})`;
      g.fillRect(x, y, s, s);
      h.fillStyle = grey(95 + r() * 20);
      h.fillRect(x, y, s, s);
    }
  } else if (style === 'glass') {
    // curtain wall: spandrel seams between floors
    h.fillStyle = grey(100);
    q.fillStyle = rm(P.frameR, P.frameM);
    for (let j = 0; j < N; j++) {
      h.fillRect(0, j * C, S, 2 * px);
      q.fillRect(0, j * C, S, C * 0.06);
    }
  }

  // ---------------------------------------------------------------- windows
  const [wx, wy, ww, wh] = WINDOW[style] ?? WINDOW.concrete;
  const fw = Math.max(1, (style === 'glass' ? 2 : 3) * px); // frame width
  const frameRGB = style === 'glass' ? 'rgba(170,182,192,0.55)' : 'rgba(210,208,204,0.6)';
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = i * C + wx * C,
        y = j * C + wy * C,
        w = ww * C,
        hh = wh * C;
      // glass: darker than the old baked look (the env map now supplies the sky reflection)
      const grd = g.createLinearGradient(x, y, x + w, y + hh);
      // the curtain wall is a tinted mirror: a lighter albedo, so the sky reflection reads
      const tint = style === 'glass' ? [88, 108, 122] : [30, 42, 54];
      const k = 0.8 + r() * 0.4;
      grd.addColorStop(0, `rgb(${tint[0] * k + 28},${tint[1] * k + 34},${tint[2] * k + 42})`);
      grd.addColorStop(1, `rgb(${tint[0] * k},${tint[1] * k},${tint[2] * k})`);
      g.fillStyle = grd;
      g.fillRect(x, y, w, hh);
      // interior hint: blinds pulled part-way down
      if (r() < 0.3) {
        g.fillStyle = `rgba(${200 + r() * 40},${190 + r() * 30},${160 + r() * 30},0.35)`;
        g.fillRect(x + fw, y + fw, w - 2 * fw, hh * (0.15 + r() * 0.45));
      }
      // height: glass recessed, frame + mullion raised
      h.fillStyle = grey(95);
      h.fillRect(x, y, w, hh);
      h.strokeStyle = grey(185);
      h.lineWidth = fw;
      h.strokeRect(x + fw / 2, y + fw / 2, w - fw, hh - fw);
      h.fillStyle = grey(185);
      h.fillRect(x + w / 2 - fw / 2, y, fw, hh);
      // roughness/metal: glass smooth + slightly metallic, frame per style
      q.fillStyle = rm(P.glassR * (0.8 + r() * 0.5), P.glassM);
      q.fillRect(x, y, w, hh);
      q.strokeStyle = rm(P.frameR, P.frameM);
      q.lineWidth = fw;
      q.strokeRect(x + fw / 2, y + fw / 2, w - fw, hh - fw);
      q.fillStyle = rm(P.frameR, P.frameM);
      q.fillRect(x + w / 2 - fw / 2, y, fw, hh);
      // mullion + frame albedo
      g.fillStyle = style === 'glass' ? 'rgba(200,210,220,0.6)' : 'rgba(230,230,230,0.8)';
      g.fillRect(x + w / 2 - px, y, 2 * px, hh);
      g.strokeStyle = frameRGB;
      g.lineWidth = fw * 0.8;
      g.strokeRect(x + fw / 2, y + fw / 2, w - fw, hh - fw);
      if (style !== 'glass') {
        g.fillStyle = 'rgba(255,255,255,0.9)';
        g.fillRect(x - 2 * px, y + hh, w + 4 * px, 3 * px); // sill
        h.fillStyle = grey(210);
        h.fillRect(x - 2 * px, y + hh, w + 4 * px, 3 * px);
        q.fillStyle = rm(P.frameR + 0.15, 0);
        q.fillRect(x - 2 * px, y + hh, w + 4 * px, 3 * px);
        h.fillStyle = grey(165); // lintel
        h.fillRect(x - px, y - 2 * px, w + 2 * px, 2 * px);
      }
      // lit windows at night
      if (r() < 0.3) {
        const warm = r();
        e.fillStyle = warm < 0.7 ? `rgb(255,${200 + r() * 40},${120 + r() * 50})` : 'rgb(190,215,255)';
        e.fillRect(x + px, y + px, w - 2 * px, hh - 2 * px);
        e.fillStyle = 'rgba(0,0,0,0.35)';
        e.fillRect(x + w / 2 - px, y, 2 * px, hh);
      }

      // ------------------------------------------------ grime streaks under the sill (wrap vertically)
      const streaks = Math.round(P.grime * (1 + r() * 3));
      for (let s = 0; s < streaks; s++) {
        const sx = x + r() * w,
          sw = (2 + r() * 7) * px,
          sl = C * (0.25 + r() * 0.6) * Math.min(1.3, P.grime + 0.3),
          a = (0.08 + r() * 0.14) * Math.min(1, P.grime + 0.2);
        for (const oy of [0, -S]) {
          const sy = y + hh + 3 * px + oy;
          const sg = g.createLinearGradient(0, sy, 0, sy + sl);
          sg.addColorStop(0, `rgba(38,34,30,${a})`);
          sg.addColorStop(1, 'rgba(38,34,30,0)');
          g.fillStyle = sg;
          g.fillRect(sx - sw / 2, sy, sw, sl);
          q.fillStyle = `rgba(0,255,0,${a * 0.8})`; // grime is rougher, less metallic
          q.fillRect(sx - sw / 2, sy, sw, sl * 0.6);
        }
      }
      // dirt collecting along the bottom of the frame
      g.fillStyle = `rgba(45,40,34,${0.1 * P.grime})`;
      g.fillRect(x, y + hh - 2 * px, w, 2 * px);

      // ------------------------------------------------ edge wear: chipped light spots on frame edges
      const chips = Math.round(P.wear * 5 * px);
      for (let c = 0; c < chips; c++) {
        const vertical = r() < 0.5;
        const cx = vertical ? x + (r() < 0.5 ? 0 : w) + (r() - 0.5) * 3 * px : x + r() * w;
        const cy = vertical ? y + r() * hh : y + hh + (r() - 0.2) * 3 * px;
        const cs = (0.8 + r() * 2) * px;
        g.fillStyle = `rgba(255,255,250,${0.15 + r() * 0.25})`;
        g.fillRect(cx, cy, cs, cs);
        h.fillStyle = grey(110);
        h.fillRect(cx, cy, cs, cs);
      }
    }
  }

  // ---------------------------------------------------------------- broad weathering
  // faint long rain streaks down the wall (wrap vertically), more on porous styles
  const long = Math.round(8 * P.grime * px);
  for (let i = 0; i < long; i++) {
    const sx = r() * S,
      sw = (1 + r() * 4) * px,
      sy = r() * S,
      sl = S * (0.2 + r() * 0.5),
      a = 0.03 + r() * 0.05;
    for (const oy of [0, -S]) {
      const sg = g.createLinearGradient(0, sy + oy, 0, sy + oy + sl);
      sg.addColorStop(0, `rgba(40,36,32,${a})`);
      sg.addColorStop(1, 'rgba(40,36,32,0)');
      g.fillStyle = sg;
      g.fillRect(sx, sy + oy, sw, sl);
    }
  }

  noise(g, S, S, photo?.color ? 6 : 14, r);
  noise(h, S, S, !photo?.color && (style === 'concrete' || style === 'brick') ? 26 : 4, r);
  noise(q, S, S, 6, r);
  const strength = { glass: 1.2, concrete: 2.2, brick: 2.6, industrial: 2.4 }[style] ?? 2;
  const nrm = heightToNormal(hgt, strength);
  finishNormals(nrm, style, photo?.normal, reps, r);
  return { map, emi, rgh, nrm };
}

function tex(c, srgb = true) {
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  return t;
}

const GRIME_BASE = { glass: 0.45, concrete: 1.0, brick: 0.9, industrial: 1.1 };

/**
 * Shader patch for facade materials: darkens towards the ground (rain splash + dirt, by world
 * height) and reacts to wetness (darker, smoother). Per-material strength lives in uniforms so
 * all four styles share one program.
 */
function patchFacade(m, grime) {
  const uGrime = { value: grime };
  m.userData.uGrime = uGrime;
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uWet = surfaceUniforms.uWet;
    shader.uniforms.uGrime = uGrime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vSurfY;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvSurfY = ( modelMatrix * vec4( transformed, 1.0 ) ).y;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vSurfY;\nuniform float uWet;\nuniform float uGrime;')
      .replace(
        '#include <map_fragment>',
        [
          '#include <map_fragment>',
          '\tfloat surfBase = 1.0 - smoothstep( 0.0, 9.0, vSurfY );',
          '\tdiffuseColor.rgb *= 1.0 - uGrime * ( 0.32 * surfBase * surfBase + 0.1 * surfBase );',
          '\tdiffuseColor.rgb *= 1.0 - 0.2 * uWet;',
        ].join('\n'),
      )
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\n\troughnessFactor = clamp( roughnessFactor * ( 1.0 - 0.45 * uWet ), 0.03, 1.0 );',
      )
      // lit windows: the night exposure is opened up, so hold the emissive back
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance *= 0.38;');
  };
  m.customProgramCacheKey = () => 'hs-facade-v1';
}

function applyFacadeMaps(m, style, size) {
  const seed = { glass: 11, concrete: 23, brick: 37, industrial: 51 }[style] ?? 7;
  const { map, emi, rgh, nrm } = drawFacade(style, seed, size);
  const surf = tex(rgh, false);
  m.map = tex(map);
  m.emissiveMap = tex(emi);
  m.roughnessMap = surf;
  m.metalnessMap = surf;
  m.normalMap = tex(nrm, false);
}

/** Facade material for a style (shared by all buildings of that style). opts.size: tile px (256 default). */
export function createFacadeMaterial(style, opts = {}) {
  const m = new THREE.MeshStandardMaterial({
    emissive: 0xffffff,
    emissiveIntensity: 0,
    vertexColors: true,
    // the packed roughness/metalness map carries the real values; these are multipliers
    roughness: 1,
    metalness: 1,
  });
  m.name = 'facade-' + style;
  m.userData.style = style;
  applyFacadeMaps(m, style, opts.size ?? BASE_TILE);
  m.normalScale.set(0.9, 0.9);
  patchFacade(m, GRIME_BASE[style] ?? 0.8);
  return m;
}

/**
 * Redraw a facade material's maps at a new tile size (e.g. 512 on high quality) and dispose the old
 * textures. withNormal = false drops the normal map (cheapest path on low quality).
 */
export function rebuildFacadeTextures(m, size = BASE_TILE, withNormal = true) {
  const style = m.userData.style ?? String(m.name).replace('facade-', '');
  const old = new Set([m.map, m.emissiveMap, m.roughnessMap, m.metalnessMap, m.normalMap]);
  applyFacadeMaps(m, style, size);
  if (!withNormal) {
    m.normalMap.dispose();
    m.normalMap = null;
  }
  for (const t of old) t?.dispose?.();
  m.needsUpdate = true;
}

/** Rough concrete for roofs, broken interiors, debris and rubble. userData.normalMap = matching pores. */
export function createConcreteTexture() {
  const S = 64;
  const c = canvas(S, S);
  const hc = canvas(S, S);
  const g = c.getContext('2d');
  const h = hc.getContext('2d');
  g.fillStyle = '#d8d6d0';
  g.fillRect(0, 0, S, S);
  h.fillStyle = grey(128);
  h.fillRect(0, 0, S, S);
  const r = rng(99);
  for (let i = 0; i < 90; i++) {
    const dark = r() < 0.5;
    g.fillStyle = `rgba(${dark ? '0,0,0' : '255,255,255'},${0.05 + r() * 0.12})`;
    const s = 1 + r() * 5;
    const x = r() * S,
      y = r() * S;
    g.fillRect(x, y, s, s);
    h.fillStyle = grey(dark ? 80 + r() * 30 : 160 + r() * 30);
    h.fillRect(x, y, s, s);
  }
  // rebar hints
  g.strokeStyle = 'rgba(90,60,40,0.35)';
  g.beginPath();
  g.moveTo(0, 20 + r() * 20);
  g.lineTo(S, 20 + r() * 20);
  g.stroke();
  noise(g, S, S, 30, r);
  noise(h, S, S, 40, r);
  const t = tex(c);
  t.userData.normalMap = tex(heightToNormal(hc, 2.5), false);
  return t;
}

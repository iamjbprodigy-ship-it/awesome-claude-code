/**
 * Facade depth for DestructibleBuilding: piers and spandrels standing proud of the window plane (so
 * windows are recessed), storefronts, cornices, parapets and roof plant. Everything is written into the
 * building's two existing material buckets (no extra draw calls) and is aligned to the cell grid, so the
 * same code emits full-length strips for an intact building and per-cell pieces for a damaged one, which
 * therefore cracks and collapses with its cells.
 *
 * Sides: 0 +x, 1 -x, 2 +z, 3 -z. `a` runs along a side (z for x-sides, x for z-sides), y is height.
 */

// window rect of each style's texture cell: pier = wall beside the window, sill/head = below/above it
const RELIEF = {
  glass: { pier: 0.03, sill: 0.07, head: 0.05, dp: 0.16, db: 0.08, win: [0.04, 0.08, 0.92, 0.86] },
  concrete: { pier: 0.165, sill: 0.285, head: 0.185, dp: 0.3, db: 0.2, win: [0.18, 0.3, 0.64, 0.5] },
  brick: { pier: 0.25, sill: 0.245, head: 0.165, dp: 0.24, db: 0.15, win: [0.28, 0.26, 0.44, 0.56] },
  industrial: { pier: 0.07, sill: 0.37, head: 0.29, dp: 0.22, db: 0.1, win: [0.08, 0.4, 0.84, 0.3] },
};
const STONE = { glass: [0.42, 0.45, 0.48], concrete: [0.62, 0.59, 0.53], brick: [0.58, 0.52, 0.43], industrial: [0.22, 0.23, 0.24] };
const AWNING = [[0.33, 0.03, 0.02], [0.02, 0.12, 0.06], [0.03, 0.07, 0.2], [0.45, 0.28, 0.03], [0.05, 0.05, 0.055]];
const WHITE = [0.95, 0.97, 1];

export function hash(n) {
  n = (n ^ 61) ^ (n >>> 16);
  n = (n + (n << 3)) | 0;
  n ^= n >>> 4;
  n = Math.imul(n, 0x27d4eb2d);
  return ((n ^ (n >>> 15)) >>> 0) / 4294967296;
}

const AXIS = [0, 0, 2, 2];
const SIGN = [1, -1, 1, -1];
const shade = (c, k) => [c[0] * k, c[1] * k, c[2] * k];

/** Box standing `depth` proud of a side: front in bucket `fb`, the four edges (optional) in the structure bucket. */
function proud(gb, b, side, a0, a1, y0, y1, depth, color, { fb = 0, uv, edge, ends = true, cap = true } = {}) {
  const axis = AXIS[side], s = SIGN[side];
  const plane = (s * (axis === 0 ? b.w : b.d)) / 2;
  const front = plane + s * depth;
  const lo = Math.min(plane, front), hi = Math.max(plane, front);
  const ec = edge ?? shade(color, 0.62);
  gb.face(fb, axis, s, front, a0, a1, y0, y1, color, uv);
  if (axis === 0) {
    if (cap) {
      gb.face(1, 1, 1, y1, lo, hi, a0, a1, ec);
      gb.face(1, 1, -1, y0, lo, hi, a0, a1, ec);
    }
    if (ends) {
      gb.face(1, 2, -1, a0, lo, hi, y0, y1, ec);
      gb.face(1, 2, 1, a1, lo, hi, y0, y1, ec);
    }
  } else {
    if (cap) {
      gb.face(1, 1, 1, y1, a0, a1, lo, hi, ec);
      gb.face(1, 1, -1, y0, a0, a1, lo, hi, ec);
    }
    if (ends) {
      gb.face(1, 0, -1, a0, lo, hi, y0, y1, ec);
      gb.face(1, 0, 1, a1, lo, hi, y0, y1, ec);
    }
  }
}

const sideInfo = (b, side) => (AXIS[side] === 0 ? { len: b.d, cell: b.cd, n: b.nz } : { len: b.w, cell: b.cw, n: b.nx });
const hasShops = (b) => b.style !== 'industrial' && b.ch > 2.6;
/** End pieces on x-sides wrap the corner so no notch shows. */
const wrap = (side, a, len, depth) => (AXIS[side] !== 0 ? a : a <= -len / 2 + 1e-4 ? a - depth : a >= len / 2 - 1e-4 ? a + depth : a);

/** Shop window + fascia (+ sometimes an awning) on one ground-floor bay. */
function shopBay(gb, b, side, bay, color) {
  const R = RELIEF[b.style], { len, cell } = sideInfo(b, side);
  const a0 = -len / 2 + bay * cell, a1 = a0 + cell;
  const seed = b.index * 977 + side * 131 + bay;
  const [wx, wy, ww, wh] = R.win;
  // sample the inside of one window of the facade texture: reflective glass, lit at night
  const k = b.uOff + bay * 0.25;
  const tu = (x) => k + (wx + 0.04 + ((x - a0) / cell) * (ww - 0.08)) / 4;
  const glassTop = b.ch - 0.75;
  const tv = (y) => b.vOff + (wy + 0.03 + ((y - 0.3) / (glassTop - 0.3)) * (wh - 0.06)) / 4;
  const uv = AXIS[side] === 0 ? (x, y, z) => [tu(z), tv(y)] : (x, y) => [tu(x), tv(y)];
  const glass = [color[0] * 0.35 + 0.45, color[1] * 0.35 + 0.47, color[2] * 0.35 + 0.5];
  // glazing sits almost flush with the wall, between stone piers that stand proud: a recessed shopfront
  const m = Math.min(0.2, cell * 0.06), depth = R.dp + 0.06;
  proud(gb, b, side, a0 + m, a1 - m, 0.3, glassTop, 0.04, glass, { uv, ends: false, cap: false });
  const sign = AWNING[Math.floor(hash(b.index * 7 + side * 3 + Math.floor(bay / 2)) * AWNING.length)];
  const last = bay === sideInfo(b, side).n - 1;
  const fascia = () => proud(gb, b, side, wrap(side, a0, len, depth + 0.05), wrap(side, a1, len, depth + 0.05), glassTop, b.ch - 0.28, depth + 0.05, sign, { fb: 1, ends: bay === 0 || last });
  if (!b.sys.budget.facadeExtras) return fascia(); // low quality: glazing + sign band only
  const stone = STONE[b.style];
  proud(gb, b, side, wrap(side, a0, len, depth), a0 + m, 0, glassTop, depth, stone, { fb: 1, cap: false });
  proud(gb, b, side, a1 - m, wrap(side, a1, len, depth), 0, glassTop, depth, stone, { fb: 1, cap: false });
  proud(gb, b, side, a0 + m, a1 - m, 0, 0.3, 0.12, [0.09, 0.09, 0.095], { fb: 1, ends: false });
  fascia();
  if (hash(seed) < 0.34) proud(gb, b, side, a0 + 0.12, a1 - 0.12, glassTop - 0.16, glassTop - 0.02, 1.15, sign, { fb: 1, edge: shade(sign, 0.8) });
}

/** Ledge above the ground floor (j = 0) and the cornice + parapet on the top floor, over [a0,a1]. */
function ledges(gb, b, side, a0, a1, ground, roof) {
  const stone = STONE[b.style], { len } = sideInfo(b, side);
  const edge = shade(stone, 0.7);
  if (ground && b.ny > 1) {
    const d = RELIEF[b.style].dp + 0.22;
    proud(gb, b, side, wrap(side, a0, len, d), wrap(side, a1, len, d), b.ch - 0.28, b.ch, d, stone, { fb: 1, edge });
  }
  if (roof) {
    const d = b.style === 'glass' || b.style === 'industrial' ? 0.3 : 0.6;
    proud(gb, b, side, wrap(side, a0, len, d), wrap(side, a1, len, d), b.h - 0.42, b.h, d, stone, { fb: 1, edge });
    // parapet: outer face slightly inside the cornice, inner face 0.3 m in
    const top = b.h + 0.75;
    proud(gb, b, side, wrap(side, a0, len, 0.12), wrap(side, a1, len, 0.12), b.h, top, 0.12, stone, { fb: 1, edge });
    const axis = AXIS[side], s = SIGN[side];
    const plane = (s * (axis === 0 ? b.w : b.d)) / 2, inner = plane - s * 0.3;
    gb.face(1, axis, -s, inner, a0, a1, b.h, top, edge);
    const lo = Math.min(plane, inner), hi = Math.max(plane, inner);
    if (axis === 0) gb.face(1, 1, 1, top, lo, hi, a0, a1, stone);
    else gb.face(1, 1, 1, top, a0, a1, lo, hi, stone);
  }
}

/** Plant boxes / stair heads on some roof cells. */
function roofPlant(gb, b, i, k) {
  if (!b.sys.budget.facadeExtras) return;
  const h = hash(b.index * 313 + i * 17 + k * 5);
  if (h > 0.2 || b.cw < 2 || b.cd < 2) return;
  const cx = -b.w / 2 + (i + 0.5) * b.cw, cz = -b.d / 2 + (k + 0.5) * b.cd;
  const big = h < 0.04;
  const sx = b.cw * (big ? 0.42 : 0.27), sz = b.cd * (big ? 0.42 : 0.22), sy = big ? 2.4 : 0.6 + h * 3;
  const v = big ? 0.3 : 0.42;
  gb.box([cx - sx, b.h, cz - sz], [cx + sx, b.h + sy, cz + sz], (axis, sign) =>
    axis === 1 && sign < 0 ? null : { bucket: 1, color: axis === 1 ? [v * 0.8, v * 0.8, v * 0.82] : [v, v, v * 1.03] });
}

/** Whole intact building: full-length strips (far fewer triangles than per cell). */
export function reliefIntact(gb, b, color) {
  const R = RELIEF[b.style];
  const uvx = b.facadeUV(0), uvz = b.facadeUV(2);
  const shops = hasShops(b) ? 1 : 0;
  for (let side = 0; side < 4; side++) {
    const uv = AXIS[side] === 0 ? uvx : uvz;
    const { len, cell, n } = sideInfo(b, side);
    const y0 = shops * b.ch;
    // low quality keeps window depth only on the floors seen from the street
    const top = Math.min(b.h, b.sys.budget.reliefFloors * b.ch);
    for (let i = 0; i <= n && top > y0; i++) {
      const a0 = -len / 2 + Math.max(0, i - R.pier) * cell, a1 = -len / 2 + Math.min(n, i + R.pier) * cell;
      proud(gb, b, side, wrap(side, a0, len, R.dp), wrap(side, a1, len, R.dp), y0, top, R.dp, color, { uv, cap: false });
    }
    for (let j = shops; j <= Math.min(b.ny, b.sys.budget.reliefFloors); j++) {
      const lo = Math.max(y0, (j - R.head) * b.ch), hi = Math.min(b.h, (j + R.sill) * b.ch);
      if (hi - lo < 0.05) continue;
      proud(gb, b, side, wrap(side, -len / 2, len, R.db), wrap(side, len / 2, len, R.db), lo, hi, R.db, color, { uv, ends: false });
    }
    if (shops) for (let i = 0; i < n; i++) shopBay(gb, b, side, i, color);
    ledges(gb, b, side, -len / 2, len / 2, true, true);
  }
  for (let k = 0; k < b.nz; k++) for (let i = 0; i < b.nx; i++) roofPlant(gb, b, i, k);
}

/** One exterior face of one solid cell of a damaged building. */
export function reliefCell(gb, b, side, i, j, k, color, uv) {
  const R = RELIEF[b.style];
  const { len, cell } = sideInfo(b, side);
  const bay = AXIS[side] === 0 ? k : i;
  const a0 = -len / 2 + bay * cell, a1 = a0 + cell;
  const y0 = j * b.ch, y1 = y0 + b.ch;
  const shop = j === 0 && hasShops(b);
  if (shop) shopBay(gb, b, side, bay, color);
  else if (j < b.sys.budget.reliefFloors) {
    const pw = R.pier * cell;
    proud(gb, b, side, wrap(side, a0, len, R.dp), a0 + pw, y0, y1, R.dp, color, { uv });
    proud(gb, b, side, a1 - pw, wrap(side, a1, len, R.dp), y0, y1, R.dp, color, { uv });
    proud(gb, b, side, a0, a1, y0, y0 + R.sill * b.ch, R.db, color, { uv, ends: false });
    proud(gb, b, side, a0, a1, y1 - R.head * b.ch, y1, R.db, color, { uv, ends: false });
  }
  ledges(gb, b, side, a0, a1, j === 0, j === b.ny - 1);
}

export { roofPlant };

/** Deterministic wall-mounted / roof air-conditioner spots: [{ cell, x, y, z, rot, s }] in building space. */
export function airconSpots(b) {
  const out = [];
  const R = RELIEF[b.style];
  if (b.style === 'glass') return out;
  const rate = b.style === 'brick' ? 0.05 : 0.018;
  for (let j = 1; j < b.ny && j < 5; j++)
    for (let side = 0; side < 4; side++) {
      const { len, cell, n } = sideInfo(b, side);
      for (let bay = 0; bay < n; bay++) {
        if (hash(b.index * 4099 + side * 521 + bay * 67 + j) > rate) continue;
        const i = AXIS[side] === 0 ? (SIGN[side] > 0 ? b.nx - 1 : 0) : bay;
        const k = AXIS[side] === 0 ? bay : SIGN[side] > 0 ? b.nz - 1 : 0;
        const a = -len / 2 + (bay + 0.5) * cell;
        const off = (AXIS[side] === 0 ? b.w : b.d) / 2 + R.db + 0.18;
        out.push({
          cell: b.idx(i, j, k),
          x: AXIS[side] === 0 ? SIGN[side] * off : a,
          y: j * b.ch + R.sill * b.ch - 0.55,
          z: AXIS[side] === 0 ? a : SIGN[side] * off,
          rot: AXIS[side] === 0 ? (SIGN[side] * Math.PI) / 2 : SIGN[side] > 0 ? 0 : Math.PI,
          s: 1,
        });
      }
    }
  return out;
}

import { CELL_PX, GRID_W } from '../../shared/constants.ts';
import { IceStage } from '../../shared/ice.ts';
import { C } from './palette.ts';

/*
 * The ice, drawn at pond resolution. A base texture is painted once (dithered tones, old skate
 * scratches, snow piled at the rim); damaged cells are drawn over it: hairline cracks, a grey
 * spiderweb, a sag that darkens and deepens over its 0.7 s, and holes of dark water with a broken
 * lip and a ripple. Every pattern is seeded by its cell, so it never flickers and never repeats as
 * a visible grid.
 */

type Ctx = CanvasRenderingContext2D;

/** Small deterministic generator, seeded per cell and purpose. */
export function seeded(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const bayer = (x: number, y: number): number => ((BAYER[(y & 3) * 4 + (x & 3)] as number) + 0.5) / 16;

function line(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, color: string): void {
  ctx.fillStyle = color;
  let x = Math.round(x0);
  let y = Math.round(y0);
  const ex = Math.round(x1);
  const ey = Math.round(y1);
  const dx = Math.abs(ex - x);
  const dy = -Math.abs(ey - y);
  const sx = x < ex ? 1 : -1;
  const sy = y < ey ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    ctx.fillRect(x, y, 1, 1);
    if (x === ex && y === ey) return;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
}

function hexRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Value noise in [0, 1] on a coarse grid, smoothly interpolated. */
function noiseField(w: number, h: number, cell: number, rnd: () => number): (x: number, y: number) => number {
  const gw = Math.ceil(w / cell) + 2;
  const gh = Math.ceil(h / cell) + 2;
  const g = Array.from({ length: gw * gh }, () => rnd());
  const at = (i: number, j: number): number => g[j * gw + i] as number;
  const s = (t: number): number => t * t * (3 - 2 * t);
  return (x, y) => {
    const fx = x / cell;
    const fy = y / cell;
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const u = s(fx - i);
    const v = s(fy - j);
    const a = at(i, j) + (at(i + 1, j) - at(i, j)) * u;
    const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * u;
    return a + (b - a) * v;
  };
}

export interface IceTones {
  tones: readonly [string, string, string];
  scratch: string;
  bubble: string;
  snow: readonly [string, string, string] | null;
}

export const DAY_ICE: IceTones = {
  tones: ['#d2e6ed', C.ice, C.iceHi],
  scratch: '#eef8fb',
  bubble: C.mist,
  snow: [C.snow, C.frost, C.mist],
};

export const BLACK_ICE: IceTones = {
  tones: ['#08151e', '#0b1b26', '#0f2230'],
  scratch: '#18313f',
  bubble: '#1d3a4a',
  snow: null,
};

/** The undamaged pond: painted once per size and tone set. */
export function paintIce(w: number, h: number, look: IceTones, seed: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d') as Ctx;
  const rnd = seeded(seed);
  const broad = noiseField(w, h, 48, rnd);
  const fine = noiseField(w, h, 9, rnd);
  const rgb = look.tones.map(hexRgb);
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = broad(x, y) * 0.8 + fine(x, y) * 0.2;
      const k = v * 2 + (bayer(x, y) - 0.5) * 0.55;
      const c = rgb[k < 0.75 ? 0 : k < 1.3 ? 1 : 2] as [number, number, number];
      const o = (y * w + x) * 4;
      img.data[o] = c[0];
      img.data[o + 1] = c[1];
      img.data[o + 2] = c[2];
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // Old skate scratches: long shallow arcs.
  for (let i = 0; i < 46; i++) {
    let x = rnd() * w;
    let y = rnd() * h;
    let a = rnd() * Math.PI * 2;
    const bend = (rnd() - 0.5) * 0.06;
    const len = 20 + rnd() * 70;
    ctx.fillStyle = look.scratch;
    for (let s = 0; s < len; s++) {
      if (rnd() > 0.12) ctx.fillRect(Math.round(x), Math.round(y), 1, 1);
      x += Math.cos(a);
      y += Math.sin(a) * 0.6;
      a += bend;
    }
  }
  // Frozen bubbles.
  for (let i = 0; i < 60; i++) {
    const x = Math.floor(rnd() * w);
    const y = Math.floor(rnd() * h);
    ctx.fillStyle = look.bubble;
    ctx.fillRect(x, y, 1, 1);
    if (rnd() < 0.4) ctx.fillRect(x + 1, y + 1, 1, 1);
  }
  if (look.snow !== null) paintRim(ctx, w, h, look.snow, rnd);
  return c;
}

/** Snow piled along the shore: an uneven drift with a lit crest and a shadow on the ice side. */
function paintRim(ctx: Ctx, w: number, h: number, snow: readonly [string, string, string], rnd: () => number): void {
  const n = noiseField(Math.max(w, h), 4, 14, rnd);
  const depth = (i: number, side: number): number => Math.round(2 + n(i, side) * 5);
  const put = (x: number, y: number, color: string): void => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, 1, 1);
  };
  for (let x = 0; x < w; x++) {
    const top = depth(x, 0);
    const bot = depth(x, 2);
    for (let y = 0; y < top; y++) put(x, y, y === top - 1 ? snow[1] : snow[0]);
    put(x, top, snow[2]);
    for (let y = h - bot; y < h; y++) put(x, y, y === h - bot ? snow[1] : snow[0]);
    put(x, h - bot - 1, snow[2]);
  }
  for (let y = 0; y < h; y++) {
    const l = depth(y, 1);
    const r = depth(y, 3);
    for (let x = 0; x < l; x++) put(x, y, x === l - 1 ? snow[1] : snow[0]);
    put(l, y, snow[2]);
    for (let x = w - r; x < w; x++) put(x, y, x === w - r ? snow[1] : snow[0]);
    put(w - r - 1, y, snow[2]);
  }
}

const tiles = new Map<string, HTMLCanvasElement>();

function tile(key: string, draw: (ctx: Ctx) => void): HTMLCanvasElement {
  let c = tiles.get(key);
  if (c === undefined) {
    c = document.createElement('canvas');
    c.width = CELL_PX;
    c.height = CELL_PX;
    draw(c.getContext('2d') as Ctx);
    tiles.set(key, c);
  }
  return c;
}

/** One fine crack running edge to edge across the cell, sometimes with a short branch. */
function hairline(ctx: Ctx, rnd: () => number): void {
  const last = CELL_PX - 1;
  const a = 3 + rnd() * 10;
  const b = 3 + rnd() * 10;
  const across = rnd() < 0.5;
  const [x0, y0, x1, y1] = across ? [0, a, last, b] : [a, 0, b, last];
  const steps = 4;
  const pts: { x: number; y: number }[] = [{ x: x0, y: y0 }];
  for (let i = 1; i < steps; i++) {
    const f = i / steps;
    const j = (rnd() - 0.5) * 3;
    pts.push({ x: x0 + (x1 - x0) * f + (across ? 0 : j), y: y0 + (y1 - y0) * f + (across ? j : 0) });
  }
  pts.push({ x: x1, y: y1 });
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1] as { x: number; y: number };
    const q = pts[i] as { x: number; y: number };
    line(ctx, p.x, p.y, q.x, q.y, C.crack);
  }
  if (rnd() < 0.5) {
    const m = pts[2] as { x: number; y: number };
    const ang = rnd() * Math.PI * 2;
    line(ctx, m.x, m.y, m.x + Math.cos(ang) * 4, m.y + Math.sin(ang) * 4, C.mist);
  }
}

/** Dithered tint that fades towards the cell edge, so damaged cells blend instead of tiling. */
function tint(ctx: Ctx, color: string, inner: number, outer: number, cx: number, cy: number): void {
  ctx.fillStyle = color;
  for (let y = 0; y < CELL_PX; y++) {
    for (let x = 0; x < CELL_PX; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const k = d <= inner ? 1 : d >= outer ? 0 : 1 - (d - inner) / (outer - inner);
      if (k > bayer(x, y)) ctx.fillRect(x, y, 1, 1);
    }
  }
}

function spiderweb(ctx: Ctx, rnd: () => number): { cx: number; cy: number } {
  const cx = 6 + rnd() * 4;
  const cy = 6 + rnd() * 4;
  // Weak ice is a warning, not a pattern: the whole cell goes grey, darker towards the web's centre.
  tint(ctx, C.grey, 9, 12, 8, 8);
  tint(ctx, C.greyDark, 2, 7, cx, cy);
  const spokes = 6 + Math.floor(rnd() * 3);
  const ring: { x: number; y: number }[] = [];
  for (let i = 0; i < spokes; i++) {
    const a = (i / spokes) * Math.PI * 2 + rnd() * 0.5;
    const len = 6 + rnd() * 4;
    const ex = cx + Math.cos(a) * len;
    const ey = cy + Math.sin(a) * len;
    const mx = cx + Math.cos(a + (rnd() - 0.5) * 0.5) * len * 0.5;
    const my = cy + Math.sin(a + (rnd() - 0.5) * 0.5) * len * 0.5;
    line(ctx, cx, cy, mx, my, C.crackDark);
    line(ctx, mx, my, ex, ey, C.crack);
    ring.push({ x: cx + Math.cos(a) * 3.5, y: cy + Math.sin(a) * 3.5 });
  }
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length] as { x: number; y: number };
    line(ctx, p.x, p.y, q.x, q.y, C.greyDark);
  });
  ctx.fillStyle = C.crackDark;
  ctx.fillRect(Math.round(cx), Math.round(cy), 1, 1);
  return { cx, cy };
}

/** Draws one damaged cell. sagK runs 0 to 1 over the sag; t is seconds for the water. */
export function drawCell(ctx: Ctx, cell: number, stage: IceStage, holeAt: (cell: number) => boolean, sagK: number, t: number): void {
  const x = (cell % GRID_W) * CELL_PX;
  const y = Math.floor(cell / GRID_W) * CELL_PX;
  if (stage === IceStage.Hairline) {
    ctx.drawImage(tile(`h${cell}`, (c) => hairline(c, seeded(cell * 7 + 1))), x, y);
  } else if (stage === IceStage.Grey) {
    ctx.drawImage(tile(`g${cell}`, (c) => spiderweb(c, seeded(cell * 7 + 2))), x, y);
  } else if (stage === IceStage.Sagging) {
    ctx.drawImage(tile(`g${cell}`, (c) => spiderweb(c, seeded(cell * 7 + 2))), x, y);
    drawSag(ctx, x, y, sagK, t);
  } else if (stage === IceStage.Hole) {
    drawHole(ctx, cell, x, y, holeAt, t);
  }
}

/** The dip: rings of darker, wetter ice that widen as the sag runs out, with a slow pulse. */
function drawSag(ctx: Ctx, x: number, y: number, k: number, t: number): void {
  const pulse = 0.5 + 0.5 * Math.sin(t * (10 + k * 14));
  const r = 3 + k * 5 + pulse * 0.8;
  const bands: [number, string][] = [
    [r, C.sag1],
    [r * 0.66, C.sag2],
    [r * 0.36, C.sag3],
  ];
  for (const [rad, color] of bands) {
    ctx.fillStyle = color;
    for (let j = 0; j < CELL_PX; j++) {
      for (let i = 0; i < CELL_PX; i++) {
        const d = Math.hypot(i + 0.5 - 8, j + 0.5 - 8);
        if (d <= rad - 0.8 || (d <= rad && bayer(i, j) < 0.5)) ctx.fillRect(x + i, y + j, 1, 1);
      }
    }
  }
  // Wet sheen on the lip of the dip.
  ctx.fillStyle = C.iceHi;
  ctx.fillRect(x + 8 - Math.round(r * 0.5), y + 8 - Math.round(r * 0.7), 2, 1);
}

function drawHole(ctx: Ctx, cell: number, x: number, y: number, holeAt: (cell: number) => boolean, t: number): void {
  const col = cell % GRID_W;
  const n = {
    up: holeAt(cell - GRID_W),
    down: holeAt(cell + GRID_W),
    left: col > 0 && holeAt(cell - 1),
    right: col < GRID_W - 1 && holeAt(cell + 1),
  };
  const mask = (n.up ? 1 : 0) | (n.down ? 2 : 0) | (n.left ? 4 : 0) | (n.right ? 8 : 0);
  ctx.drawImage(tile(`w${cell}|${mask}`, (c) => paintWater(c, seeded(cell * 7 + 3), n)), x, y);
  // A ripple widening from a point of the water, on its own beat per cell.
  const rnd = seeded(cell * 7 + 4);
  const period = 1.6 + rnd() * 0.8;
  const phase = ((t + rnd() * period) % period) / period;
  const cx = x + 5 + Math.floor(rnd() * 6);
  const cy = y + 5 + Math.floor(rnd() * 6);
  const r = 1 + phase * 6;
  ctx.fillStyle = phase < 0.6 ? C.waterHi : C.waterMid;
  for (let a = 0; a < 16; a++) {
    const px = Math.round(cx + Math.cos((a / 16) * Math.PI * 2) * r);
    const py = Math.round(cy + Math.sin((a / 16) * Math.PI * 2) * r * 0.6);
    if (px > x + 1 && px < x + CELL_PX - 2 && py > y + 1 && py < y + CELL_PX - 2) ctx.fillRect(px, py, 1, 1);
  }
  // A chip of ice drifting on the water.
  const drift = Math.sin(t * 0.7 + rnd() * 6);
  ctx.fillStyle = C.foam;
  ctx.fillRect(x + 6 + Math.round(drift * 2), y + 9 + Math.round(Math.cos(t * 0.5 + cell) * 1), 2, 1);
}

function paintWater(ctx: Ctx, rnd: () => number, n: { up: boolean; down: boolean; left: boolean; right: boolean }): void {
  // Deep in the middle, lighter where the water meets the ice.
  for (let y = 0; y < CELL_PX; y++) {
    for (let x = 0; x < CELL_PX; x++) {
      const edge = Math.min(n.left ? 9 : x, n.right ? 9 : CELL_PX - 1 - x, n.up ? 9 : y, n.down ? 9 : CELL_PX - 1 - y);
      ctx.fillStyle = edge <= 2 ? C.waterMid : edge <= 3 && bayer(x, y) < 0.5 ? C.waterMid : C.water;
      ctx.fillRect(x, y, 1, 1);
    }
  }
  // A broken lip of ice on every side that meets solid ice: a lit crest, notched here and there.
  const notch = Math.floor(rnd() * 12);
  const lip = (at: (i: number, d: number) => [number, number]): void => {
    for (let i = 0; i < CELL_PX; i++) {
      const deep = i >= notch && i < notch + 3 ? 1 : 2;
      for (let d = 0; d < deep; d++) {
        const [px, py] = at(i, d);
        ctx.fillStyle = d === 0 ? C.iceHi : C.frost;
        ctx.fillRect(px, py, 1, 1);
      }
      const [sx, sy] = at(i, deep);
      ctx.fillStyle = C.ink;
      ctx.fillRect(sx, sy, 1, 1);
    }
  };
  if (!n.up) lip((i, d) => [i, d]);
  if (!n.down) lip((i, d) => [i, CELL_PX - 1 - d]);
  if (!n.left) lip((i, d) => [d, i]);
  if (!n.right) lip((i, d) => [CELL_PX - 1 - d, i]);
  // Round the corners where two lips meet, so a lone hole is not a square.
  const corner = (cx: number, cy: number, sx: number, sy: number): void => {
    ctx.fillStyle = C.frost;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4 - j; i++) ctx.fillRect(cx + sx * i, cy + sy * j, 1, 1);
    ctx.fillStyle = C.iceHi;
    ctx.fillRect(cx, cy, 1, 1);
  };
  const last = CELL_PX - 1;
  if (!n.up && !n.left) corner(0, 0, 1, 1);
  if (!n.up && !n.right) corner(last, 0, -1, 1);
  if (!n.down && !n.left) corner(0, last, 1, -1);
  if (!n.down && !n.right) corner(last, last, -1, -1);
}

/** Cells whose stage changed between two frames, for cracks, sounds and sag timing. */
export function iceChanges(before: Uint8Array, after: Uint8Array): { cell: number; from: IceStage; to: IceStage }[] {
  const out: { cell: number; from: IceStage; to: IceStage }[] = [];
  for (let i = 0; i < after.length; i++) {
    if (before[i] !== after[i]) out.push({ cell: i, from: before[i] as IceStage, to: after[i] as IceStage });
  }
  return out;
}

import { C, WRAPS } from './palette.ts';
import type { Outfit } from './palette.ts';

/*
 * Sprites drawn from character maps, one character per pixel, '.' transparent. Bodies are top-down
 * at three-quarter view: a 10 x 12 upper body from a map, with legs, blades, the scarf tail and a
 * reaching arm added in code so they can move. Every sprite is built once per colouring and cached.
 */

type Ctx = CanvasRenderingContext2D;
type Facing = 'down' | 'up' | 'side';

const FRONT = [
  '....oo....',
  '...oHHo...',
  '...ohho...',
  '..ohhhho..',
  '.ohhhhhho.',
  '.oHHHHHHo.',
  '.osesseso.',
  '.osssssso.',
  'offffffffo',
  'oCcccfFcCo',
  'oCcccfFcCo',
  '.oCccccCo.',
];

const BACK = [
  '....oo....',
  '...oHHo...',
  '...ohho...',
  '..ohhhho..',
  '.ohhhhhho.',
  '.oHHHHHHo.',
  '.orrrrrro.',
  '.orrrrrro.',
  'offffffffo',
  'okkkKkkkko',
  'okkkkKkkko',
  '.oKKKKKKo.',
];

const SIDE = [
  '...oo.....',
  '..oHHo....',
  '...ohho...',
  '..ohhhho..',
  '..ohhhhho.',
  '.oHHHHHHHo',
  '.orrsseso.',
  '.orrsssso.',
  'okofffffo.',
  'okkoccCco.',
  'okkoccCco.',
  '.ooocccco.',
];

const HAT = ['..oo..', '.oHHo.', 'ohhhho', 'oHHHHo'];

const PRESENT = [
  '..o.o..',
  '.oRoRo.',
  'oooRooo',
  'owwRwWo',
  'oRRRRRo',
  'owwRwWo',
  'oWWRWWo',
  'ooooooo',
];

const GOLD = [
  '..oo.oo..',
  '.oRRoRRo.',
  'ooooRoooo',
  'owwwRwwWo',
  'owwwRwwWo',
  'oRRRRRRRo',
  'owwwRwwWo',
  'oWWWRWWWo',
  'ooooooooo',
];

/** A carried present, riding the stack on a skater's back. */
const MINI = ['ooo', 'oRo', 'ooo'];

const SLED = [
  '..................ll',
  '.oooooooooooooooo.l.',
  'oWWWWWWWWWWWWWWWWol.',
  'oWbbbbbbbbbbbbbbWo..',
  'oWbBbbbbbbbbbbBbWo..',
  'oWBBBBBBBBBBBBBBWo..',
  'owwwwwwwwwwwwwwwwo..',
  '.oooooooooooooooo...',
  '..d...........d.....',
  'llllllllllllllllll..',
];

export const SKATER_W = 10;
export const SKATER_H = 12;
export const SLED_W = SLED[0]?.length ?? 18;
export const SLED_H = SLED.length;

function build(rows: readonly string[], colors: Record<string, string>, mirror = false): HTMLCanvasElement {
  const w = rows[0]?.length ?? 0;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = rows.length;
  const ctx = c.getContext('2d') as Ctx;
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const col = colors[row[x] as string];
      if (col === undefined) continue;
      ctx.fillStyle = col;
      ctx.fillRect(mirror ? w - 1 - x : x, y, 1, 1);
    }
  });
  return c;
}

const sprites = new Map<string, HTMLCanvasElement>();
function cached(key: string, make: () => HTMLCanvasElement): HTMLCanvasElement {
  let c = sprites.get(key);
  if (c === undefined) {
    c = make();
    sprites.set(key, c);
  }
  return c;
}

function bodyColors(o: Outfit): Record<string, string> {
  return {
    o: C.ink,
    h: o.hat,
    H: o.hatHi,
    s: C.skin,
    e: C.ink,
    r: C.hair,
    f: o.scarf,
    F: o.scarfShade,
    c: C.coat,
    C: C.coatShade,
    k: C.sack,
    K: C.sackShade,
  };
}

function upperBody(o: Outfit, facing: Facing, left: boolean): HTMLCanvasElement {
  const rows = facing === 'down' ? FRONT : facing === 'up' ? BACK : SIDE;
  return cached(`body|${o.hat}|${o.scarf}|${facing}|${left}`, () => build(rows, bodyColors(o), left));
}

export interface SkaterPose {
  facing: Facing;
  /** Facing left (side view mirrored). */
  left: boolean;
  /** Stride phase, 0 or 1, while moving. */
  stride: 0 | 1;
  moving: boolean;
  /** Unit vector the scarf tail streams along (opposite the motion), or null when still. */
  tail: { x: number; y: number } | null;
  /** Unit vector of a reaching arm, or null. */
  reach: { x: number; y: number } | null;
  /** Carried presents and whether one is gold. */
  stack: number;
  gold: boolean;
  /** Seconds, for the scarf flutter and stack wobble. */
  t: number;
}

/** Hand position for a reaching arm, relative to the ground point; the rope starts here. */
export function handOffset(reach: { x: number; y: number }): { x: number; y: number } {
  return { x: Math.round(reach.x * 6), y: Math.round(-5 + reach.y * 4) };
}

/** Draws a skater with its feet on (x, y). */
export function drawSkater(ctx: Ctx, x: number, y: number, o: Outfit, p: SkaterPose): void {
  const top = y - 14;
  const lx = x - 5;
  // Shadow on the ice.
  ctx.fillStyle = 'rgba(16, 35, 46, 0.22)';
  ctx.fillRect(x - 4, y + 1, 8, 2);
  ctx.fillRect(x - 3, y + 3, 6, 1);

  drawLegs(ctx, x, y, p);
  const tailBehind = p.tail !== null && p.tail.y < 0;
  if (tailBehind) drawTail(ctx, x, top + 8, o, p);
  ctx.drawImage(upperBody(o, p.facing, p.left), lx, top);
  if (p.tail !== null && !tailBehind) drawTail(ctx, x, top + 8, o, p);
  if (p.reach !== null) drawArm(ctx, x, y, p.reach);
  drawStack(ctx, x, top, p);
}

function drawLegs(ctx: Ctx, x: number, y: number, p: SkaterPose): void {
  const lift = (leg: 0 | 1): number => (p.moving && p.stride === leg ? 1 : 0);
  if (p.facing === 'side') {
    const dir = p.left ? -1 : 1;
    const a = p.moving ? (p.stride === 0 ? 2 : -1) : 1;
    const b = p.moving ? (p.stride === 0 ? -1 : 2) : -1;
    for (const off of [a, b]) {
      ctx.fillStyle = C.boot;
      ctx.fillRect(x + off * dir - 1, y - 2, 2, 2);
      ctx.fillStyle = C.blade;
      ctx.fillRect(x + off * dir - 2, y, 4, 1);
    }
    return;
  }
  for (const [leg, lx] of [[0, x - 3], [1, x + 1]] as const) {
    const up = lift(leg);
    ctx.fillStyle = C.boot;
    ctx.fillRect(lx, y - 2 - up, 2, 2);
    ctx.fillStyle = C.blade;
    ctx.fillRect(lx, y - up, 2, 1);
  }
}

function drawTail(ctx: Ctx, x: number, neckY: number, o: Outfit, p: SkaterPose): void {
  const d = p.tail as { x: number; y: number };
  const sx = x + Math.round(d.x * 3);
  for (let i = 1; i <= 3; i++) {
    const wave = i > 1 ? Math.round(Math.sin(p.t * 14 + i * 1.3)) : 0;
    const px = sx + Math.round(d.x * i * 1.4 - d.y * wave);
    const py = neckY + Math.round(d.y * i * 1.2 + d.x * wave * 0.5) + (i > 1 ? 1 : 0);
    ctx.fillStyle = i === 3 ? o.scarfShade : o.scarf;
    ctx.fillRect(px, py, 2, 2);
  }
}

function drawArm(ctx: Ctx, x: number, y: number, r: { x: number; y: number }): void {
  const h = handOffset(r);
  const sx = x + Math.round(r.x * 3);
  const sy = y - 6;
  const steps = 4;
  ctx.fillStyle = C.coat;
  for (let i = 0; i < steps; i++) {
    ctx.fillRect(Math.round(sx + ((x + h.x - sx) * i) / steps), Math.round(sy + ((y + h.y - sy) * i) / steps), 1, 1);
  }
  ctx.fillStyle = C.skin;
  ctx.fillRect(x + h.x, y + h.y, 1, 1);
}

function drawStack(ctx: Ctx, x: number, top: number, p: SkaterPose): void {
  const n = Math.min(p.stack, 8);
  if (n === 0) return;
  const plain = cached('mini', () => build(MINI, { o: C.ink, R: WRAPS[0]?.[0] ?? C.frost }));
  const gold = cached('mini-gold', () => build(MINI, { o: C.ink, R: C.gold }));
  for (let i = 0; i < n; i++) {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const sway = Math.round(Math.sin(p.t * 6 + row) * (row > 1 ? 1 : 0));
    const img = p.gold && i === n - 1 ? gold : plain;
    ctx.drawImage(img, x - 3 + col * 3 + sway, top - 2 - row * 3);
  }
}

/** A hat bobbing in a hole where someone went through. */
export function drawFloatingHat(ctx: Ctx, x: number, y: number, o: Outfit, t: number): void {
  const img = cached(`hat|${o.hat}`, () => build(HAT, { o: C.ink, h: o.hat, H: o.hatHi }));
  const bob = Math.round(Math.sin(t * 3) * 0.8);
  ctx.drawImage(img, x - 3, y - 3 + bob);
}

/** An ordinary present centred on (x, y), wrapped by id. */
export function drawPresent(ctx: Ctx, x: number, y: number, id: number): void {
  const wrap = WRAPS[id % WRAPS.length] as [string, string];
  const img = cached(`present|${wrap[0]}`, () => build(PRESENT, { o: C.ink, w: wrap[0], W: wrap[1], R: C.snow }));
  ctx.drawImage(img, x - 3, y - 5);
}

/** The gold present centred on (x, y), with a glint that crosses it every couple of seconds. */
export function drawGold(ctx: Ctx, x: number, y: number, t: number): void {
  const img = cached('gold', () => build(GOLD, { o: C.ink, w: C.gold, W: C.goldShade, R: C.goldHi }));
  ctx.drawImage(img, x - 4, y - 6);
  drawGlint(ctx, x - 2, y - 4, t);
}

/** A four-point star that flares and fades on a 1.6 s cycle. */
export function drawGlint(ctx: Ctx, x: number, y: number, t: number): void {
  const k = (t % 1.6) / 1.6;
  if (k > 0.35) return;
  const r = k < 0.17 ? 2 : 1;
  ctx.fillStyle = C.white;
  ctx.fillRect(x, y, 1, 1);
  ctx.fillRect(x - r, y, r, 1);
  ctx.fillRect(x + 1, y, r, 1);
  ctx.fillRect(x, y - r, 1, r);
  ctx.fillRect(x, y + 1, 1, r);
}

/** A sled centred on (x, y) with its blanket in the seat colour, and up to 6 banked presents on it. */
export function drawSled(ctx: Ctx, x: number, y: number, blanket: string, blanketShade: string, banked: number): void {
  const img = cached(`sled|${blanket}`, () =>
    build(SLED, { o: C.woodDark, W: C.woodHi, w: C.wood, b: blanket, B: blanketShade, d: C.woodDark, l: C.blade }),
  );
  const lx = Math.round(x - SLED_W / 2);
  const ty = Math.round(y - SLED_H / 2);
  ctx.drawImage(img, lx, ty);
  const n = Math.min(banked, 6);
  for (let i = 0; i < n; i++) drawPresent(ctx, lx + 4 + i * 2 + (i % 2), ty + 4 - (i % 2) * 2, i);
}

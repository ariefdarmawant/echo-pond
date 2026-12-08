/*
 * The game's own pixel font: 7 px caps, 5 px x-height, 2 px descenders, variable width, 1 px
 * spacing. Every on-screen string is drawn with it, in the pond and in the overlays. Glyph rows
 * are top to bottom; '#' is ink.
 */

export const FONT_H = 9;
export const CAP_H = 7;
const SPACE_W = 3;
const GAP = 1;

const G: Record<string, string> = {
  A: '.##./#..#/#..#/####/#..#/#..#/#..#',
  B: '###./#..#/#..#/###./#..#/#..#/###.',
  C: '.##./#..#/#.../#.../#.../#..#/.##.',
  D: '###./#..#/#..#/#..#/#..#/#..#/###.',
  E: '####/#.../#.../###./#.../#.../####',
  F: '####/#.../#.../###./#.../#.../#...',
  G: '.##./#..#/#.../#.##/#..#/#..#/.###',
  H: '#..#/#..#/#..#/####/#..#/#..#/#..#',
  I: '###/.#./.#./.#./.#./.#./###',
  J: '..##/...#/...#/...#/#..#/#..#/.##.',
  K: '#..#/#..#/#.#./##../#.#./#..#/#..#',
  L: '#.../#.../#.../#.../#.../#.../####',
  M: '#...#/##.##/#.#.#/#.#.#/#...#/#...#/#...#',
  N: '#..#/##.#/##.#/#.##/#.##/#..#/#..#',
  O: '.##./#..#/#..#/#..#/#..#/#..#/.##.',
  P: '###./#..#/#..#/###./#.../#.../#...',
  Q: '.##./#..#/#..#/#..#/#..#/#.#./.#.#',
  R: '###./#..#/#..#/###./#.#./#..#/#..#',
  S: '.###/#.../#.../.##./...#/...#/###.',
  T: '#####/..#../..#../..#../..#../..#../..#..',
  U: '#..#/#..#/#..#/#..#/#..#/#..#/.##.',
  V: '#...#/#...#/#...#/.#.#./.#.#./..#../..#..',
  W: '#...#/#...#/#...#/#.#.#/#.#.#/##.##/#...#',
  X: '#..#/#..#/.##./.##./.##./#..#/#..#',
  Y: '#...#/#...#/.#.#./..#../..#../..#../..#..',
  Z: '####/...#/..#./.#../#.../#.../####',
  a: '..../..../.##./...#/.###/#..#/.###',
  b: '#.../#.../###./#..#/#..#/#..#/###.',
  c: '..../..../.##./#.../#.../#.../.##.',
  d: '...#/...#/.###/#..#/#..#/#..#/.###',
  e: '..../..../.##./#..#/####/#.../.##.',
  f: '.##/#../###/#../#../#../#..',
  g: '..../..../.###/#..#/#..#/#..#/.###/...#/.##.',
  h: '#.../#.../###./#..#/#..#/#..#/#..#',
  i: '#/./#/#/#/#/#',
  j: '..#/.../..#/..#/..#/..#/..#/#.#/.#.',
  k: '#.../#.../#..#/#.#./##../#.#./#..#',
  l: '#./#./#./#./#./#./.#',
  m: '...../...../####./#.#.#/#.#.#/#.#.#/#.#.#',
  n: '..../..../###./#..#/#..#/#..#/#..#',
  o: '..../..../.##./#..#/#..#/#..#/.##.',
  p: '..../..../###./#..#/#..#/#..#/###./#.../#...',
  q: '..../..../.###/#..#/#..#/#..#/.###/...#/...#',
  r: '.../.../#.#/##./#../#../#..',
  s: '..../..../.###/#.../.##./...#/###.',
  t: '.#./.#./###/.#./.#./.#./..#',
  u: '..../..../#..#/#..#/#..#/#..#/.###',
  v: '...../...../#...#/#...#/.#.#./.#.#./..#..',
  w: '...../...../#...#/#.#.#/#.#.#/#.#.#/.#.#.',
  x: '..../..../#..#/#..#/.##./#..#/#..#',
  y: '..../..../#..#/#..#/#..#/#..#/.###/...#/.##.',
  z: '..../..../####/..#./.#../#.../####',
  '0': '.##./#..#/#.##/##.#/#..#/#..#/.##.',
  '1': '.#./##./.#./.#./.#./.#./###',
  '2': '.##./#..#/...#/..#./.#../#.../####',
  '3': '###./...#/...#/.##./...#/...#/###.',
  '4': '#..#/#..#/#..#/####/...#/...#/...#',
  '5': '####/#.../#.../###./...#/...#/###.',
  '6': '.##./#.../#.../###./#..#/#..#/.##.',
  '7': '####/...#/...#/..#./.#../.#../.#..',
  '8': '.##./#..#/#..#/.##./#..#/#..#/.##.',
  '9': '.##./#..#/#..#/.###/...#/...#/.##.',
  '.': '././././././#',
  ',': '././././././#/#/.',
  ':': '././#/././#/.',
  '·': '././././#/./.',
  '/': '...#/...#/..#./.#../.#../#.../#...',
  '-': '.../.../.../###/.../.../...',
  '−': '.../.../.../###/.../.../...',
  '+': '.../.../.#./###/.#./.../...',
  '?': '.##./#..#/...#/..#./.#../..../.#..',
  '!': '#/#/#/#/#/./#',
  "'": '#/#/././././.',
  '(': '.#/#./#./#./#./#./.#',
  ')': '#./.#/.#/.#/.#/.#/#.',
  _: '..../..../..../..../..../..../####',
  '<': '.../..#/.#./#../.#./..#/...',
};

interface Glyph {
  w: number;
  rows: string[];
}

const glyphs = new Map<string, Glyph>();
for (const [ch, spec] of Object.entries(G)) {
  const rows = spec.split('/');
  glyphs.set(ch, { w: Math.max(...rows.map((r) => r.length)), rows });
}

/** A box for a character the font does not have, after trying it without accents. */
const MISSING: Glyph = { w: 3, rows: ['...', '###', '#.#', '#.#', '#.#', '###', '...'] };

function glyphOf(ch: string): Glyph | null {
  if (ch === ' ') return null;
  const g = glyphs.get(ch) ?? glyphs.get(ch.normalize('NFD').replace(/[̀-ͯ]/g, '').charAt(0));
  return g ?? MISSING;
}

/** Width in font pixels. */
export function textWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const g = glyphOf(ch);
    w += (g === null ? SPACE_W : g.w) + GAP;
  }
  return Math.max(0, w - GAP);
}

/** Breaks text into lines no wider than maxW font pixels, at spaces (a single long word overflows). */
export function wrapText(text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const next = line === '' ? word : `${line} ${word}`;
      if (line !== '' && textWidth(next) > maxW) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** Joins " · "-separated parts into lines no wider than maxW font pixels, breaking only between parts. */
export function wrapAtSeparators(text: string, maxW: number): string {
  const lines: string[] = [];
  for (const part of text.split(' \u00b7 ')) {
    const last = lines[lines.length - 1];
    if (last !== undefined && textWidth(`${last} \u00b7 ${part}`) <= maxW) lines[lines.length - 1] = `${last} \u00b7 ${part}`;
    else lines.push(part);
  }
  return lines.join('\n');
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Draws one line with its top-left at (x, y), each font pixel s by s. */
export function drawText(ctx: Ctx, text: string, x: number, y: number, color: string, s = 1): void {
  ctx.fillStyle = color;
  let cx = x;
  for (const ch of text) {
    const g = glyphOf(ch);
    if (g === null) {
      cx += (SPACE_W + GAP) * s;
      continue;
    }
    g.rows.forEach((row, ry) => {
      for (let rx = 0; rx < row.length; rx++) if (row[rx] === '#') ctx.fillRect(cx + rx * s, y + ry * s, s, s);
    });
    cx += (g.w + GAP) * s;
  }
}

export interface TextStyle {
  color: string;
  /** Drawn one pixel down and right of the ink, for text over busy ice. */
  shadow?: string;
}

const cache = new Map<string, HTMLCanvasElement>();
const CACHE_MAX = 256;

/** A one-line text bitmap at font scale 1, cached. */
export function textImage(text: string, style: TextStyle): HTMLCanvasElement {
  const key = `${style.color}|${style.shadow ?? ''}|${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const c = document.createElement('canvas');
  const pad = style.shadow === undefined ? 0 : 1;
  c.width = Math.max(1, textWidth(text) + pad);
  c.height = FONT_H + pad;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  if (style.shadow !== undefined) drawText(ctx, text, 1, 1, style.shadow);
  drawText(ctx, text, 0, 0, style.color);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, c);
  return c;
}

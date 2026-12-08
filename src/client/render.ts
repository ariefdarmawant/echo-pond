import type { PondSnapshot, PondSnapshotBody } from '../shared/codec.ts';
import { CELL_PX, GOLD_VALUE, GRID_H, GRID_W, LOOP_SEC, MAX_SPEED_PX_S } from '../shared/constants.ts';
import { IceStage, cellOf } from '../shared/ice.ts';
import type { Layout } from '../shared/layouts.ts';
import type { Vec } from '../shared/types.ts';
import { FONT_H, textImage } from './art/font.ts';
import { Fx } from './art/fx.ts';
import { DAY_ICE, drawCell, paintIce } from './art/ice.ts';
import { C, YOU, outfitFor } from './art/palette.ts';
import { drawFloatingHat, drawGold, drawPresent, drawSkater, drawSled, handOffset } from './art/sprites.ts';
import type { SkaterPose } from './art/sprites.ts';

/*
 * Draws the pond as pixel art at its native 640 x 384, then scales that image onto the screen
 * canvas with no smoothing. The scale is a whole number of device pixels per pond pixel, letterboxed;
 * on dense screens where a whole number would waste a fifth of the space it fills instead (each pond
 * pixel is then 2 or more device pixels, so the unevenness is at most one).
 */

export const POND_W = GRID_W * CELL_PX;
export const POND_H = GRID_H * CELL_PX;
/** How long a reaching arm stays out after a scoop, grab, release, deliver or mime. */
export const ACTION_MS = 450;
const PLATE_FLIP_MS = 320;
const SAG_MS = 700;
/** Self-echo afterimages, this far behind the echo (ms). */
const GHOST_LAG_MS = [70, 140, 210] as const;
const HISTORY_MS = 1400;
const SLEIGH_SPEED = 210;

const PLATE_STYLE: Record<Plate['kind'], { color: string; bg: string }> = {
  name: { color: C.snow, bg: 'rgba(10, 24, 34, 0.6)' },
  real: { color: C.ink, bg: C.snow },
  bot: { color: C.mist, bg: C.slate },
  echo: { color: C.snow, bg: C.red },
};

export type ActionKind = 'scoop' | 'grab' | 'release' | 'deliver' | 'mime';

export interface Plate {
  text: string;
  /** echo: one of your own echoes, labelled with the loop it replays. */
  kind: 'name' | 'real' | 'bot' | 'echo';
  /** What it showed before the last flip, and when that flip started (local ms). */
  was: 'name' | 'real' | 'bot' | 'echo';
  flipAt: number;
}

export interface Scene {
  /** The world to draw: interpolated, or a frame off the tape during a rewind. Null before the first snapshot. */
  view: Pick<PondSnapshot, 'phase' | 'loopIndex' | 'loopT' | 'bodies' | 'presents'> | null;
  /** Your body as of the newest snapshot, drawn at mePos when predicted. */
  me: PondSnapshotBody | null;
  mePos: Vec | null;
  meGrabbing: boolean;
  ice: Uint8Array;
  /** Cell to the local time (ms) its sag was first drawn. */
  sagAt: ReadonlyMap<number, number>;
  layout: Layout | null;
  /** Name plates for rival bodies. */
  plates: ReadonlyMap<number, Plate>;
  actions: ReadonlyMap<number, { at: number; kind: ActionKind }>;
  score: number;
  nowMs: number;
  /** 0 to 1 while the tape rewinds, else null. */
  rewindK: number | null;
  /** Watching before dropping in. */
  spectating: boolean;
  /** Black ice over everything, 0 to 1 (the title fading out). */
  cover: number;
}

export interface Fit {
  /** CSS px per pond pixel. */
  cssScale: number;
  cssW: number;
  cssH: number;
}

interface Motion {
  facing: SkaterPose['facing'];
  left: boolean;
  dist: number;
  history: { x: number; y: number; t: number }[];
}

export class Renderer {
  readonly fx = new Fx();
  private readonly screen: CanvasRenderingContext2D;
  private readonly canvas: HTMLCanvasElement;
  private readonly world: CanvasRenderingContext2D;
  private readonly base: HTMLCanvasElement;
  private readonly motion = new Map<number, Motion>();
  private deviceScale = 1;
  private lastMs = 0;

  constructor(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('2d canvas unavailable');
    this.canvas = canvas;
    this.screen = ctx;
    const w = document.createElement('canvas');
    w.width = POND_W;
    w.height = POND_H;
    this.world = w.getContext('2d') as CanvasRenderingContext2D;
    this.base = paintIce(POND_W, POND_H, DAY_ICE, 7);
  }

  /** Sizes the canvas for a box of availW x availH CSS px. */
  fit(availW: number, availH: number): Fit {
    const dpr = window.devicePixelRatio || 1;
    const exact = Math.min((availW * dpr) / POND_W, (availH * dpr) / POND_H);
    const whole = Math.floor(exact);
    const s = whole >= 1 && !(dpr >= 2 && whole < exact * 0.8) ? whole : exact;
    this.deviceScale = s;
    this.canvas.width = Math.round(POND_W * s);
    this.canvas.height = Math.round(POND_H * s);
    const cssW = (POND_W * s) / dpr;
    const cssH = (POND_H * s) / dpr;
    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;
    return { cssScale: s / dpr, cssW, cssH };
  }

  /** Forget per-body motion and effects (a new connection). */
  reset(): void {
    this.motion.clear();
    this.fx.clear();
  }

  draw(sc: Scene): void {
    const dt = Math.min(0.1, Math.max(0, (sc.nowMs - this.lastMs) / 1000));
    this.lastMs = sc.nowMs;
    this.fx.update(dt);
    const c = this.world;
    const t = sc.nowMs / 1000;
    c.imageSmoothingEnabled = false;
    c.drawImage(this.base, 0, 0);
    this.drawIce(sc, t);

    const view = sc.view;
    const bodies = view === null ? [] : this.placeBodies(sc, view.bodies);
    this.track(bodies, sc.nowMs, sc.rewindK !== null);
    this.drawTrails(sc.nowMs);
    if (sc.layout !== null) this.drawSleds(sc.layout, sc.me?.seat ?? null, sc.score);
    if (view !== null) {
      this.drawPresents(view, sc.layout, t);
      if (view.phase === 'loop' && sc.layout !== null) this.drawSleigh(view.loopT, sc.layout);
      this.drawBodies(bodies, sc, t);
    }
    this.fx.draw(c);
    if (view !== null) {
      this.drawPlates(bodies, sc);
      if (view.phase === 'loop' && view.loopT < 2.5 && sc.mePos !== null) this.drawLocator(sc.mePos, t);
    }
    if (sc.spectating) {
      c.fillStyle = 'rgba(10, 24, 34, 0.35)';
      c.fillRect(0, 0, POND_W, POND_H);
    }
    if (sc.rewindK !== null) this.drawTapeMarks(t);
    if (sc.cover > 0) {
      c.globalAlpha = Math.min(1, sc.cover);
      c.fillStyle = C.night;
      c.fillRect(0, 0, POND_W, POND_H);
      c.globalAlpha = 1;
    }
    this.blit(sc.rewindK, t);
  }

  // ---- world ----

  private drawIce(sc: Scene, t: number): void {
    const stage = sc.ice;
    const holeAt = (cell: number): boolean => stage[cell] === IceStage.Hole;
    for (let cell = 0; cell < stage.length; cell++) {
      const s = stage[cell] as IceStage;
      if (s === IceStage.White) continue;
      const since = sc.sagAt.get(cell);
      const sagK = since === undefined ? 0 : Math.min(1, (sc.nowMs - since) / SAG_MS);
      drawCell(this.world, cell, s, holeAt, sagK, t);
    }
  }

  /** Your body is drawn where prediction puts it; everyone else as interpolated. */
  private placeBodies(sc: Scene, list: readonly PondSnapshotBody[]): PondSnapshotBody[] {
    return list.map((b) => (sc.me !== null && b.id === sc.me.id && sc.rewindK === null ? { ...sc.me, ...(sc.mePos ?? { x: b.x, y: b.y }) } : b));
  }

  private track(bodies: PondSnapshotBody[], nowMs: number, rewinding: boolean): void {
    const seen = new Set<number>();
    for (const b of bodies) {
      seen.add(b.id);
      let m = this.motion.get(b.id);
      if (m === undefined) {
        m = { facing: 'down', left: false, dist: 0, history: [] };
        this.motion.set(b.id, m);
      }
      const last = m.history[m.history.length - 1];
      const dx = last === undefined ? 0 : b.x - last.x;
      const dy = last === undefined ? 0 : b.y - last.y;
      const step = Math.hypot(dx, dy);
      // A jump (rewind, respawn) breaks the trail instead of drawing a streak across the pond.
      if (step > 40 || rewinding) m.history = [];
      else m.dist += step;
      if (step > 0.15 && step <= 40) {
        if (Math.abs(dx) > Math.abs(dy) * 1.1) {
          m.facing = 'side';
          m.left = dx < 0;
        } else m.facing = dy < 0 ? 'up' : 'down';
      }
      m.history.push({ x: b.x, y: b.y, t: nowMs });
      while (m.history.length > 0 && nowMs - (m.history[0] as { t: number }).t > HISTORY_MS) m.history.shift();
    }
    for (const id of [...this.motion.keys()]) if (!seen.has(id)) this.motion.delete(id);
  }

  /** Blade marks: two thin lines that fade behind every skater. */
  private drawTrails(nowMs: number): void {
    const c = this.world;
    for (const m of this.motion.values()) {
      const h = m.history;
      for (let i = 1; i < h.length; i++) {
        const a = h[i - 1] as { x: number; y: number; t: number };
        const b = h[i] as { x: number; y: number; t: number };
        const age = (nowMs - b.t) / HISTORY_MS;
        if (age > 0.9 || Math.hypot(b.x - a.x, b.y - a.y) < 0.6) continue;
        c.fillStyle = age < 0.45 ? C.white : C.iceHi;
        const nx = Math.sign(b.y - a.y) || 0;
        const ny = Math.sign(a.x - b.x) || 0;
        c.fillRect(Math.round(b.x + nx * 2), Math.round(b.y + 2 + ny), 1, 1);
        c.fillRect(Math.round(b.x - nx * 2), Math.round(b.y + 2 - ny), 1, 1);
      }
    }
  }

  private drawSleds(layout: Layout, mySeat: number | null, score: number): void {
    layout.sleds.forEach((s, seat) => {
      const mine = seat === mySeat;
      const o = outfitFor(seat, mine);
      drawSled(this.world, s.x, s.y, o.scarf, o.scarfShade, mine ? score : 0);
    });
  }

  private drawPresents(view: NonNullable<Scene['view']>, layout: Layout | null, t: number): void {
    const c = this.world;
    for (const p of view.presents) {
      if (p.state === 'carried' || p.state === 'banked') continue;
      const drop = layout?.drops[p.id - 1];
      const gold = drop?.value === GOLD_VALUE;
      if (p.state === 'ice') {
        if (gold) drawGold(c, Math.round(p.x), Math.round(p.y), t);
        else drawPresent(c, Math.round(p.x), Math.round(p.y), p.id);
        continue;
      }
      if (drop === undefined || view.phase !== 'loop') continue;
      // Falling: a shadow grows where it will land, then the box drops onto it.
      const left = drop.t - view.loopT;
      const warn = gold ? 4 : 3;
      if (left > warn || left < 0) continue;
      const k = 1 - left / warn;
      const w = Math.max(2, Math.round(2 + k * (gold ? 8 : 6)));
      c.fillStyle = `rgba(16, 35, 46, ${0.1 + k * 0.22})`;
      c.fillRect(Math.round(p.x - w / 2), Math.round(p.y + 1), w, 2);
      if (left < 0.6) {
        const h = Math.round(left * left * 220);
        if (gold) drawGold(c, Math.round(p.x), Math.round(p.y) - h, t);
        else drawPresent(c, Math.round(p.x), Math.round(p.y) - h, p.id);
      }
    }
  }

  /** Two passes a loop: one as the loop opens, one over the gold just as it drops. */
  private drawSleigh(loopT: number, layout: Layout): void {
    const passes: { x: number; y: number; dir: number }[] = [];
    const open = -70 + loopT * SLEIGH_SPEED;
    if (open < POND_W + 70) passes.push({ x: open, y: 96, dir: 1 });
    const gold = layout.drops.find((d) => d.value === GOLD_VALUE);
    if (gold !== undefined) {
      const x = gold.pos.x - (loopT - (gold.t - 0.6)) * SLEIGH_SPEED;
      if (x > -70 && x < POND_W + 70 && loopT < LOOP_SEC) passes.push({ x, y: gold.pos.y - 34, dir: -1 });
    }
    for (const p of passes) drawSleighShadow(this.world, p.x, p.y, p.dir);
  }

  private drawBodies(bodies: PondSnapshotBody[], sc: Scene, t: number): void {
    const c = this.world;
    const byId = new Map(bodies.map((b) => [b.id, b]));
    const order = [...bodies].sort((a, b) => a.y - b.y);
    for (const b of order) {
      const mine = b.role === 'you' || b.role === 'self-echo';
      const outfit = mine ? YOU : outfitFor(b.seat, false);
      if (!b.alive) {
        if (sc.ice[cellOf(b)] === IceStage.Hole) drawFloatingHat(c, Math.round(b.x), Math.round(b.y), outfit, t + b.id);
        continue;
      }
      const m = this.motion.get(b.id);
      const pose = this.poseOf(b, m, byId, sc, t);
      if (b.role === 'self-echo' && m !== undefined) {
        // Afterimages: where the echo was a moment ago, fainter the older.
        GHOST_LAG_MS.forEach((lag, i) => {
          const at = sampleHistory(m.history, sc.nowMs - lag);
          if (at === null) return;
          c.globalAlpha = 0.16 - i * 0.045;
          drawSkater(c, Math.round(at.x), Math.round(at.y), outfit, { ...pose, reach: null });
        });
      }
      c.globalAlpha = b.role === 'self-echo' ? 0.55 : 1;
      drawSkater(c, Math.round(b.x), Math.round(b.y), outfit, pose);
      c.globalAlpha = 1;
    }
    // Ropes over everything, hand to sack.
    for (const b of bodies) {
      const target = b.alive ? byId.get(b.tugTarget) : undefined;
      if (target === undefined) continue;
      const dir = unit(target.x - b.x, target.y - b.y);
      const hand = handOffset(dir);
      drawRope(c, b.x + hand.x, b.y + hand.y, target.x, target.y - 7, t);
    }
  }

  private poseOf(b: PondSnapshotBody, m: Motion | undefined, byId: Map<number, PondSnapshotBody>, sc: Scene, t: number): SkaterPose {
    const speed = Math.hypot(b.vx, b.vy);
    const moving = speed > 12;
    const target = byId.get(b.tugTarget);
    let reach: Vec | null = null;
    if (target !== undefined) reach = unit(target.x - b.x, target.y - b.y);
    else {
      const act = sc.actions.get(b.id);
      const isMeGrabbing = sc.me !== null && b.id === sc.me.id && sc.meGrabbing;
      if (isMeGrabbing || (act !== undefined && sc.nowMs - act.at < ACTION_MS)) {
        reach = moving ? unit(b.vx, b.vy) : m?.facing === 'up' ? { x: 0, y: -1 } : m?.facing === 'side' ? { x: m.left ? -1 : 1, y: 0 } : { x: 0, y: 1 };
      }
    }
    return {
      facing: m?.facing ?? 'down',
      left: m?.left ?? false,
      stride: Math.floor((m?.dist ?? 0) / 7) % 2 === 0 ? 0 : 1,
      moving,
      tail: speed > 25 ? unit(-b.vx, -b.vy) : null,
      reach,
      stack: b.stack,
      gold: b.gold,
      t: t + b.id * 0.37,
    };
  }

  private drawPlates(bodies: PondSnapshotBody[], sc: Scene): void {
    const c = this.world;
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    const items = bodies
      .filter((b) => b.alive && sc.plates.has(b.id))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    for (const b of items) {
      const plate = sc.plates.get(b.id) as Plate;
      const k = Math.min(1, (sc.nowMs - plate.flipAt) / PLATE_FLIP_MS);
      const kind = k < 0.5 ? plate.was : plate.kind;
      const squash = k < 1 ? Math.abs(Math.cos(k * Math.PI)) : 1;
      const style = PLATE_STYLE[kind];
      const img = textImage(plate.text, { color: style.color });
      const rows = Math.ceil(Math.min(b.stack, 8) / 2);
      const w = img.width + 4;
      const full = FONT_H + 1;
      const h = Math.max(1, Math.round(full * squash));
      const x = Math.round(b.x - w / 2);
      // Just above the hat and whatever is stacked on the sack, nudged up past any plate already there.
      let top = Math.round(b.y - 17 - rows * 3 - full);
      for (let tries = 0; tries < 4; tries++) {
        const hit = placed.find((p) => x < p.x + p.w + 1 && p.x < x + w + 1 && top < p.y + p.h + 1 && p.y < top + full + 1);
        if (hit === undefined) break;
        top = hit.y - full - 1;
      }
      placed.push({ x, y: top, w, h: full });
      const y = top + Math.round((full - h) / 2);
      c.globalAlpha = kind === 'echo' ? 0.85 : 1;
      c.fillStyle = style.bg;
      c.fillRect(x, y, w, h);
      if (squash > 0.3) c.drawImage(img, 0, 0, img.width, img.height, x + 2, y + 1, img.width, Math.max(1, h - 1));
      c.globalAlpha = 1;
    }
  }

  /** A small red arrow over you as each loop opens, so you find yourself at once. */
  private drawLocator(p: Vec, t: number): void {
    const c = this.world;
    const x = Math.round(p.x);
    const y = Math.round(p.y - 23 + Math.sin(t * 8) * 1.5);
    c.fillStyle = C.ink;
    c.fillRect(x - 3, y - 1, 7, 1);
    c.fillStyle = C.red;
    c.fillRect(x - 3, y, 7, 1);
    c.fillRect(x - 2, y + 1, 5, 1);
    c.fillRect(x - 1, y + 2, 3, 1);
    c.fillRect(x, y + 3, 1, 1);
  }

  /** The rewind's on-screen marks: scanlines, a snowy tracking band and the double arrow. */
  private drawTapeMarks(t: number): void {
    const c = this.world;
    c.fillStyle = 'rgba(30, 70, 95, 0.16)';
    c.fillRect(0, 0, POND_W, POND_H);
    c.fillStyle = 'rgba(10, 24, 34, 0.18)';
    for (let y = 0; y < POND_H; y += 2) c.fillRect(0, y, POND_W, 1);
    const band = Math.floor((t * 260) % (POND_H + 40)) - 20;
    for (let i = 0; i < 90; i++) {
      c.fillStyle = i % 3 === 0 ? C.white : C.frost;
      c.fillRect(Math.floor(Math.random() * POND_W), band + Math.floor(Math.random() * 10), 1 + Math.floor(Math.random() * 3), 1);
    }
    if (Math.floor(t * 3) % 2 === 0) {
      c.fillStyle = C.snow;
      for (const ox of [0, 8]) {
        for (let r = 0; r < 9; r++) {
          const half = 4 - Math.abs(4 - r);
          c.fillRect(14 + ox + (4 - half), 14 + r, half + 1, 1);
        }
      }
    }
  }

  /** World image onto the screen; during a rewind, in strips that slip sideways like a worn tape. */
  private blit(rewindK: number | null, t: number): void {
    const s = this.deviceScale;
    const ctx = this.screen;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const src = this.world.canvas;
    if (rewindK === null) {
      ctx.drawImage(src, 0, 0, POND_W * s, POND_H * s);
      return;
    }
    ctx.fillStyle = C.night;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    const strip = 24;
    for (let y = 0; y < POND_H; y += strip) {
      const wobble = Math.round(Math.sin(t * 23 + y * 0.31) * 2 + (Math.random() < 0.08 ? (Math.random() - 0.5) * 8 : 0));
      ctx.drawImage(src, 0, y, POND_W, strip, Math.round(wobble * s), Math.round(y * s), Math.round(POND_W * s), Math.round(strip * s));
    }
  }
}

function unit(x: number, y: number): Vec {
  const len = Math.hypot(x, y);
  return len < 1e-6 ? { x: 0, y: 1 } : { x: x / len, y: y / len };
}

function sampleHistory(h: { x: number; y: number; t: number }[], at: number): Vec | null {
  for (let i = h.length - 1; i > 0; i--) {
    const b = h[i] as { x: number; y: number; t: number };
    const a = h[i - 1] as { x: number; y: number; t: number };
    if (a.t <= at && at <= b.t) {
      const f = b.t === a.t ? 0 : (at - a.t) / (b.t - a.t);
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
  }
  return null;
}

/** Rope from a hand to a sack: slack sags, a taut rope hums. */
function drawRope(c: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, t: number): void {
  const len = Math.hypot(x1 - x0, y1 - y0);
  const sag = Math.max(0, 9 - len * 0.22);
  const hum = sag < 1 ? Math.sin(t * 60) * 0.6 : 0;
  const n = Math.max(2, Math.ceil(len));
  let lx = Number.NaN;
  let ly = Number.NaN;
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const x = Math.round(x0 + (x1 - x0) * f);
    const y = Math.round(y0 + (y1 - y0) * f + Math.sin(f * Math.PI) * (sag + hum));
    if (x === lx && y === ly) continue;
    c.fillStyle = C.woodDark;
    c.fillRect(x, y + 1, 1, 1);
    c.fillStyle = '#cdb68c';
    c.fillRect(x, y, 1, 1);
    lx = x;
    ly = y;
  }
}

/** A sleigh and two reindeer seen as a shadow on the ice; dir 1 flies right, -1 left. */
function drawSleighShadow(c: CanvasRenderingContext2D, x: number, y: number, dir: number): void {
  const px = (dx: number, dy: number, w: number, h: number): void => {
    c.fillRect(Math.round(x + (dir > 0 ? dx : -dx - w)), Math.round(y + dy), w, h);
  };
  c.fillStyle = 'rgba(16, 35, 46, 0.17)';
  // Sleigh: a curled front, a deep body, a runner.
  px(-30, -3, 16, 6);
  px(-16, -6, 3, 4);
  px(-32, 3, 20, 1);
  px(-13, 2, 2, 1);
  // Reins.
  px(-14, -2, 6, 1);
  // Two reindeer, one ahead of the other.
  for (const ox of [-6, 8]) {
    px(ox, -2, 8, 3);
    px(ox + 7, -5, 2, 3);
    px(ox + 8, -7, 1, 2);
    px(ox + 6, -8, 1, 2);
    px(ox + 9, -8, 1, 1);
    px(ox + 1, 1, 1, 3);
    px(ox + 6, 1, 1, 3);
  }
}

/** Speed of a body as a share of top speed, for sound. */
export function speed01(b: { vx: number; vy: number }): number {
  return Math.min(1, Math.hypot(b.vx, b.vy) / MAX_SPEED_PX_S);
}

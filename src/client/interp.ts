import type { PondSnapshot, PondSnapshotBody, PondSnapshotPresent } from '../shared/codec.ts';
import { IceStage } from '../shared/ice.ts';

/*
 * Everyone but you is drawn INTERP_DELAY_MS behind the newest snapshot, blended between the two
 * snapshots around that moment. Time runs on the server clock (serverT), mapped to local time by
 * the fastest packet seen, so network jitter does not bend the timeline. No DOM here.
 */

/** How far behind the newest snapshot the world is drawn. Two snapshot gaps plus margin at 20 Hz. */
export const INTERP_DELAY_MS = 120;
/** A body that moved further than this between two snapshots jumped (rewind, respawn): no sliding. */
const TELEPORT_PX = 64;
/** Frames kept while nothing samples (a hidden tab still receives); older ones are dropped. */
const MAX_FRAMES = 64;
/** How fast the clock offset relaxes toward slower packets (per push), after a route gets slower. */
const OFFSET_RELAX = 0.02;

interface Frame {
  s: PondSnapshot;
  /** serverT in ms. */
  t: number;
}

const lerp = (a: number, b: number, f: number): number => a + (b - a) * f;

function blendBody(a: PondSnapshotBody, b: PondSnapshotBody, f: number): PondSnapshotBody {
  if (Math.hypot(b.x - a.x, b.y - a.y) > TELEPORT_PX) return f < 0.5 ? a : { ...a, x: b.x, y: b.y, vx: b.vx, vy: b.vy };
  return { ...a, x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f), vx: lerp(a.vx, b.vx, f), vy: lerp(a.vy, b.vy, f) };
}

function blendPresent(a: PondSnapshotPresent, b: PondSnapshotPresent, f: number): PondSnapshotPresent {
  if (Math.hypot(b.x - a.x, b.y - a.y) > TELEPORT_PX) return f < 0.5 ? a : { ...a, x: b.x, y: b.y };
  return { ...a, x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f) };
}

/** Positions blend; discrete fields (stack, alive, state, phase) come from the older frame. */
function blend(a: PondSnapshot, b: PondSnapshot, f: number): PondSnapshot {
  const bBodies = new Map(b.bodies.map((x) => [x.id, x]));
  const bodies = a.bodies.map((x) => {
    const y = bBodies.get(x.id);
    return y === undefined ? x : blendBody(x, y, f);
  });
  const aIds = new Set(a.bodies.map((x) => x.id));
  for (const y of b.bodies) if (!aIds.has(y.id)) bodies.push(y);

  const bPresents = new Map(b.presents.map((x) => [x.id, x]));
  const presents = a.presents.map((x) => {
    const y = bPresents.get(x.id);
    return y === undefined ? x : blendPresent(x, y, f);
  });

  const samePhase = a.phase === b.phase && a.loopIndex === b.loopIndex && b.loopT >= a.loopT;
  return {
    ...a,
    serverT: lerp(a.serverT, b.serverT, f),
    loopT: samePhase ? lerp(a.loopT, b.loopT, f) : a.loopT,
    bodies,
    presents,
    iceChanges: [],
  };
}

export class InterpBuffer {
  private frames: Frame[] = [];
  /** serverT ms minus local ms, for the fastest packet seen (least network delay). */
  private offset: number | null = null;

  get size(): number {
    return this.frames.length;
  }

  push(s: PondSnapshot, recvMs: number): void {
    const t = s.serverT * 1000;
    const last = this.frames[this.frames.length - 1];
    // Out of order or a repeat: keep the timeline monotonic.
    if (last !== undefined && t <= last.t) return;
    const o = t - recvMs;
    if (this.offset === null || o > this.offset) this.offset = o;
    else this.offset += (o - this.offset) * OFFSET_RELAX;
    this.frames.push({ s, t });
    if (this.frames.length > MAX_FRAMES) this.frames.splice(0, this.frames.length - MAX_FRAMES);
  }

  /** The world as it was INTERP_DELAY_MS before the newest snapshot, at local time renderMs. */
  sample(renderMs: number): PondSnapshot | null {
    const first = this.frames[0];
    const newest = this.frames[this.frames.length - 1];
    if (first === undefined || newest === undefined || this.offset === null) return null;
    const target = renderMs + this.offset - INTERP_DELAY_MS;
    if (target >= newest.t) return { ...newest.s, iceChanges: [] };
    if (target <= first.t) return { ...first.s, iceChanges: [] };
    let i = 0;
    while (i + 1 < this.frames.length && (this.frames[i + 1] as Frame).t <= target) i++;
    // Frames before the one just under the target will never be needed again.
    if (i > 0) {
      this.frames.splice(0, i);
      i = 0;
    }
    const a = this.frames[0] as Frame;
    const b = this.frames[1] as Frame;
    return blend(a.s, b.s, (target - a.t) / (b.t - a.t));
  }

  /**
   * Drops every frame but the newest and lines the clock up so the newest is what is drawn now.
   * For a tab coming back from the background: show the present, never replay the backlog.
   */
  resync(): void {
    const newest = this.frames[this.frames.length - 1];
    if (newest === undefined) return;
    this.frames = [newest];
    // Leave the offset alone: new frames still land on the same clock, and the target already sits
    // at or before the newest frame, so sample() holds it until the next one arrives.
  }

  /** Forgets frames and clock, for a new connection (the pond clock may start over). */
  clear(): void {
    this.frames = [];
    this.offset = null;
  }
}

interface IceEntry {
  t: number;
  changes: PondSnapshot['iceChanges'];
  reset: boolean;
}

/**
 * Ice changes arrive as deltas inside snapshots. They are applied when the drawn world reaches
 * their snapshot, so a hole opens in step with the bodies around it.
 */
export class IceTimeline {
  readonly stage: Uint8Array;
  private queue: IceEntry[] = [];

  constructor(cells: number) {
    this.stage = new Uint8Array(cells);
  }

  /** reset: clear the ice before applying (a new connection, whose first snapshot has only non-White cells). */
  push(serverT: number, changes: PondSnapshot['iceChanges'], reset: boolean): void {
    if (changes.length === 0 && !reset) return;
    this.queue.push({ t: serverT, changes, reset });
  }

  advanceTo(serverT: number): void {
    let n = 0;
    while (n < this.queue.length && (this.queue[n] as IceEntry).t <= serverT) this.apply(this.queue[n++] as IceEntry);
    if (n > 0) this.queue.splice(0, n);
  }

  flush(): void {
    for (const e of this.queue) this.apply(e);
    this.queue = [];
  }

  private apply(e: IceEntry): void {
    if (e.reset) this.stage.fill(IceStage.White);
    for (const c of e.changes) if (c.cell >= 0 && c.cell < this.stage.length) this.stage[c.cell] = c.stage;
  }
}

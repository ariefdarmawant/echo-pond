import { GRID_H, GRID_W } from '../shared/constants.ts';
import { LAYOUTS } from '../shared/layouts.ts';
import type { Layout } from '../shared/layouts.ts';
import type { Body, BodyKind, Input, Recording, Vec } from '../shared/types.ts';
import type { Persona, createBotBrain } from './bot.ts';
import { recordedPosition } from './echo.ts';
import type { Recorder } from './echo.ts';

/*
 * Who sits where in a pond. A seat index is a layout seat (its spawn and sled). A stranger keeps
 * the sled it was recorded at, its "origin": its run only makes sense from there, so it starts
 * where its recording starts and banks at that sled even when it sits in another seat number.
 * Each human also has a "family": their live body plus their self-echoes.
 */

export type Brain = ReturnType<typeof createBotBrain>;

export interface Joiner {
  sessionId: string;
  visitorId: string;
  name: string;
  tzOffsetMin: number;
  country: string | null;
}

export interface Human extends Joiner {
  seat: number;
  status: 'pending' | 'active' | 'held';
  /** Hold expired: no longer in the pond, kept only for this set's results. */
  gone: boolean;
  dropsInAtT: number;
  /** Live body this set; null until the human drops in. */
  bodyId: number | null;
  heldUntil: number;
  holdBrain: Brain | null;
  holdPersona: Persona | null;
  input: Input;
  ackSeq: number;
  recorder: Recorder | null;
  /** The current run is being played connected from start to end. */
  runClean: boolean;
  /** This set's runs, by loop index. */
  runs: (Recording | undefined)[];
  firstLoop: number | null;
  lastLoop: number;
  poolRecording: Recording | null;
  /** Points delivered by each self, by the loop index the self was played in. */
  delivered: number[];
  selfDrowned: number;
  /** Ice stages this viewer has been sent. */
  sentStage: Uint8Array;
  revealed: boolean;
  mimeSeen: boolean;
}

export interface Stranger {
  rec: Recording;
  name: string;
  origin: number;
  /** Replay cursor: loop time of the last tick, -1 at loop start. */
  prevT: number;
  outcome: {
    recordingId: string;
    stolenFrom: number;
    drowned: number;
    tookGold: boolean;
    goldFrom: { tzOffsetMin: number; atMs: number } | null;
  };
}

export type Occupant =
  | { kind: 'human'; human: Human }
  | { kind: 'stranger'; s: Stranger }
  /** poolEmpty: the seat is a bot because the layout's pool was known to be empty (see copy.tagBot). */
  | { kind: 'bot'; persona: Persona; brain: Brain; poolEmpty: boolean };

export interface Seat {
  index: number;
  bodyId: number;
  occ: Occupant;
  reservedFor: Human | null;
}

export interface SelfEcho {
  bodyId: number;
  human: Human;
  rec: Recording;
  /** Loop index the run was played in. */
  origin: number;
  prevT: number;
}

export const NEUTRAL_INPUT: Input = { seq: 0, ax: 0, ay: 0, grab: false };

export function newHuman(j: Joiner, clock: number): Human {
  return {
    sessionId: j.sessionId,
    visitorId: j.visitorId,
    name: j.name,
    tzOffsetMin: j.tzOffsetMin,
    country: j.country,
    seat: 0,
    status: 'active',
    gone: false,
    dropsInAtT: clock,
    bodyId: null,
    heldUntil: 0,
    holdBrain: null,
    holdPersona: null,
    input: NEUTRAL_INPUT,
    ackSeq: 0,
    recorder: null,
    runClean: false,
    runs: [],
    firstLoop: null,
    lastLoop: 0,
    poolRecording: null,
    delivered: [],
    selfDrowned: 0,
    sentStage: new Uint8Array(GRID_W * GRID_H),
    revealed: false,
    mimeSeen: false,
  };
}

/** Clears what a human did in the last set; seat, connection and what the client has been sent stay. */
export function resetForSet(h: Human): void {
  h.runs = [];
  h.delivered = [];
  h.firstLoop = null;
  h.lastLoop = 0;
  h.poolRecording = null;
  h.selfDrowned = 0;
  h.revealed = false;
  h.mimeSeen = false;
  h.recorder = null;
}

/** A human's line in the set results, or null if they never got a body this set. Ties go to the earlier self. */
export function humanResult(
  h: Human,
): { sessionId: string; visitorId: string; delivered: number; bestSelf: number; worstSelf: number; selfDrowned: number; selves: number } | null {
  if (h.firstLoop === null) return null;
  let best = h.firstLoop;
  let worst = h.firstLoop;
  let total = 0;
  for (let j = h.firstLoop; j <= h.lastLoop; j++) {
    const d = h.delivered[j] ?? 0;
    total += d;
    if (d > (h.delivered[best] ?? 0)) best = j;
    if (d < (h.delivered[worst] ?? 0)) worst = j;
  }
  return {
    sessionId: h.sessionId,
    visitorId: h.visitorId,
    delivered: total,
    bestSelf: best + 1,
    worstSelf: worst + 1,
    selfDrowned: h.selfDrowned,
    selves: h.lastLoop - h.firstLoop + 1,
  };
}

/** A seat replaying this visitor's own recording first, then a bot seat, then any stranger seat; null if none is open. */
export function seatForNewcomer(seats: Iterable<Seat>, visitorId: string): Seat | null {
  const open = [...seats].filter((s) => s.occ.kind !== 'human' && s.reservedFor === null).sort((a, b) => a.index - b.index);
  const own = open.find((s) => s.occ.kind === 'stranger' && s.occ.s.rec.visitorId === visitorId);
  return own ?? open.find((s) => s.occ.kind === 'bot') ?? open[0] ?? null;
}

export function firstFreeSeat(seats: Map<number, Seat>, layout: Layout): number | null {
  for (let i = 0; i < layout.spawns.length; i++) if (!seats.has(i)) return i;
  return null;
}

export function occupantName(occ: Occupant): string {
  if (occ.kind === 'human') return occ.human.name;
  if (occ.kind === 'bot') return occ.persona.name;
  return occ.s.name;
}

/**
 * The first persona (in this set's shuffled order) whose name nobody in the pond uses. Strangers
 * take persona names too, so a name never tells a recording from a bot.
 */
export function unusedPersona(order: Persona[], seats: Iterable<Seat>, humans: Iterable<Human>): Persona {
  const used = new Set<string>();
  for (const s of seats) used.add(occupantName(s.occ).toLowerCase());
  for (const h of humans) used.add(h.name.toLowerCase());
  const pick = order.find((p) => !used.has(p.name.toLowerCase())) ?? order[0];
  if (pick === undefined) throw new Error('no personas to name a seat');
  return pick;
}

function at(list: Vec[], i: number, what: string, layout: Layout): Vec {
  const v = list[i];
  if (v === undefined) throw new RangeError(`layout ${layout.id} has no ${what} ${i}`);
  return v;
}

/**
 * A fresh body for a loop. `home` is the seat whose sled it banks at (and whose spawn it starts on,
 * unless it replays a recording, which it starts where the recording starts).
 */
export function makeBody(layout: Layout, id: number, seat: number, kind: BodyKind, name: string, home: number, rec: Recording | null): Body {
  const spawn = at(layout.spawns, home, 'spawn', layout);
  const start = (rec === null ? null : recordedPosition(rec, 0)) ?? spawn;
  const sled = at(layout.sleds, home, 'sled', layout);
  return {
    id,
    seat,
    kind,
    name,
    pos: { x: start.x, y: start.y },
    vel: { x: 0, y: 0 },
    stack: 0,
    gold: false,
    alive: true,
    tug: null,
    sledPos: { x: sled.x, y: sled.y },
  };
}

/** The layout seat a recording was played from: the spawn nearest its first frame. */
export function originSeat(rec: Recording, layout: Layout): number {
  const start = recordedPosition(rec, 0);
  if (start === null) return 0;
  let best = 0;
  let bestD = Infinity;
  layout.spawns.forEach((s, i) => {
    const d = Math.hypot(s.x - start.x, s.y - start.y);
    if (d < bestD) {
      best = i;
      bestD = d;
    }
  });
  return best;
}

/** The layout after this one in LAYOUTS; a layout not in the list (tests) stays put. */
export function nextLayout(layout: Layout): Layout {
  const i = LAYOUTS.findIndex((l) => l.id === layout.id);
  return i < 0 ? layout : (LAYOUTS[(i + 1) % LAYOUTS.length] as Layout);
}

/** Fisher-Yates on a copy, driven by the injected rng. */
export function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** Unique enough for a Blobs key written with onlyIfNew: wall-clock ms plus 31 random bits, base 36. */
export function recordingId(nowMs: number, rng: () => number): string {
  return `${Math.max(0, Math.floor(nowMs)).toString(36)}-${Math.floor(rng() * 0x80000000).toString(36)}`;
}

/**
 * What the pool returned, trusted only as far as it is usable here: this layout, nobody in the pond,
 * playable frames and an events list, no repeats, at most n. `dropped` counts what was refused.
 */
export function validStrangers(recs: unknown, layoutId: string, excludeVisitorIds: string[], n: number): { kept: Recording[]; dropped: number } {
  if (!Array.isArray(recs)) return { kept: [], dropped: 0 };
  const excluded = new Set(excludeVisitorIds);
  const ids = new Set<string>();
  const kept: Recording[] = [];
  let dropped = 0;
  for (const r of recs as Recording[]) {
    if (kept.length >= n) break;
    const usable =
      r?.layoutId === layoutId &&
      !excluded.has(r.visitorId) &&
      !ids.has(r.id) &&
      r.frames instanceof Int16Array &&
      r.frames.length >= 2 &&
      Array.isArray(r.events);
    if (!usable) {
      dropped += 1;
      continue;
    }
    ids.add(r.id);
    kept.push(r);
  }
  return { kept, dropped };
}

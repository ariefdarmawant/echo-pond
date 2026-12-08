import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BREAK_LOAD,
  GOLD_VALUE,
  GRID_H,
  GRID_W,
  HAIRLINE_LOAD,
  LOOP_SEC,
  MAX_HUMANS_PER_POND,
  RECORD_HZ,
  RESULTS_SEC,
  REVEAL_FALLBACK_SEC,
  REWIND_SEC,
  SEAT_HOLD_SEC,
  SIM_HZ,
  STRANGER_SEATS,
} from '../src/shared/constants';
import { IceStage, applyLoad, cellOf } from '../src/shared/ice';
import { LAYOUTS } from '../src/shared/layouts';
import type { Layout } from '../src/shared/layouts';
import type { PondSnapshot, PondSnapshotBody } from '../src/shared/codec';
import { DelayedView, PERSONAS, createBotBrain } from '../src/server/bot';
import { Pond } from '../src/server/pond';
import type { RecordingSource, SetResult } from '../src/server/pond';
import type { Input, PondEvent, RecordedEvent, Recording, Vec } from '../src/shared/types';

// Same brains, but counted: lets a test see which claims Map each brain was built with.
vi.mock('../src/server/bot', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/server/bot')>();
  return { ...mod, createBotBrain: vi.fn(mod.createBotBrain) };
});

const DT = 1 / SIM_HZ;
const SET_SEC = 3 * LOOP_SEC + 2 * REWIND_SEC;
const MILL = LAYOUTS[0] as Layout;
const PERSONA_NAMES = new Set(PERSONAS.map((p) => p.name));
/** Mill Pond's seats without any drops: nothing to scoop, so only what a test scripts happens. */
const BARE: Layout = { ...MILL, id: 'bare-test', drops: [] };

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function spawnOf(layout: Layout, seat: number): Vec {
  return layout.spawns[seat] as Vec;
}

function recording(id: string, layoutId: string, path: (t: number) => Vec, events: RecordedEvent[] = [], over: Partial<Recording> = {}): Recording {
  const n = LOOP_SEC * RECORD_HZ;
  const frames = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const p = path(i / RECORD_HZ);
    frames[2 * i] = Math.round(p.x * 4);
    frames[2 * i + 1] = Math.round(p.y * 4);
  }
  return {
    id, layoutId, visitorId: `visitor-${id}`, createdAt: 1_764_000_000_000, tzOffsetMin: 0, country: null, initials: null,
    frames, events, ...over,
  };
}

/** Walks a 32 px square from the seat's spawn, towards the middle of the pond, 8 s a lap: spreads its load so it never sinks itself. */
function pacer(id: string, layout: Layout, seat: number, events: RecordedEvent[] = [], over: Partial<Recording> = {}): Recording {
  const s = spawnOf(layout, seat);
  const sx = s.x < 320 ? 1 : -1;
  const sy = s.y < 192 ? 1 : -1;
  return recording(id, layout.id, (t) => {
    const d = (t * 16) % 128;
    const side = Math.floor(d / 32);
    const k = d - side * 32;
    const [dx, dy] = side === 0 ? [k, 0] : side === 1 ? [32, k] : side === 2 ? [32 - k, 32] : [0, 32 - k];
    return { x: s.x + sx * dx, y: s.y + sy * dy };
  }, events, over);
}

function statue(id: string, layoutId: string, at: Vec, events: RecordedEvent[] = []): Recording {
  return recording(id, layoutId, () => at, events);
}

/** Pacers on the far seats 2..6, clear of seat 0 where the first human sits. */
function pacers(layout: Layout, prefix = 'r', seats = [2, 3, 4, 5, 6]): Recording[] {
  return seats.map((seat) => pacer(`${prefix}${seat}`, layout, seat));
}

const human = (sid: string, over: Partial<{ name: string; tzOffsetMin: number; country: string | null }> = {}) => ({
  sessionId: sid,
  visitorId: `v${sid}`,
  name: sid.toUpperCase(),
  tzOffsetMin: 0,
  country: null,
  ...over,
});

interface Logged {
  setNo: number;
  loopIndex: number;
  loopT: number;
  e: PondEvent;
}

class Harness {
  readonly pond: Pond;
  readonly results: SetResult[] = [];
  readonly calls: { layoutId: string; n: number; exclude: string[]; freeOrigins?: number[] }[] = [];
  readonly events: Logged[] = [];
  ticks = 0;
  nowMs = 1_765_000_000_000;

  /** raw: hand back the recordings unfiltered; otherwise the stub, like the real pool, returns only the asked layout. */
  /** soloSeat: where a lone human sits; tests pin it to seat 0 unless they ask for the real (random) choice with 'random'. */
  /** knownEmpty: what the stub pool says about the layout's pool being empty (false: unknown or not empty). */
  constructor(opts: { layout?: Layout; recs?: Recording[] | ((call: number) => Recording[]); throws?: boolean; seed?: number; raw?: boolean; soloSeat?: 'random'; knownEmpty?: boolean } = {}) {
    const source: RecordingSource = {
      knownEmpty: () => opts.knownEmpty ?? false,
      pickStrangers: (layoutId, n, exclude, freeOrigins) => {
        this.calls.push({ layoutId, n, exclude: [...exclude], freeOrigins: freeOrigins === undefined ? undefined : [...freeOrigins] });
        if (opts.throws) throw new Error('blobs down');
        const recs = typeof opts.recs === 'function' ? opts.recs(this.calls.length - 1) : (opts.recs ?? []);
        return (opts.raw ? recs : recs.filter((r) => r.layoutId === layoutId)).slice(0, n);
      },
    };
    this.pond = new Pond('p1', opts.layout ?? MILL, {
      source,
      rng: mulberry32(opts.seed ?? 7),
      onSetEnd: (r) => this.results.push(r),
      now: () => this.nowMs,
      ...(opts.soloSeat === 'random' ? {} : { soloSeat: () => 0 }),
    });
  }

  get sec(): number {
    return this.ticks * DT;
  }

  tick(each?: () => void): void {
    each?.();
    this.pond.tick(DT);
    this.ticks += 1;
    this.nowMs += 1000 * DT;
    for (const e of this.pond.drainEvents()) {
      this.events.push({ setNo: this.results.length, loopIndex: this.pond.loopIndex, loopT: this.pond.loopT, e });
    }
  }

  to(sec: number, each?: () => void): void {
    const target = Math.round(sec * SIM_HZ);
    while (this.ticks < target) this.tick(each);
  }

  until(pred: () => boolean, maxSec = 200, each?: () => void): void {
    const limit = this.ticks + maxSec * SIM_HZ;
    while (!pred()) {
      if (this.ticks >= limit) throw new Error('condition never held');
      this.tick(each);
    }
  }

  /** Runs until loop `loopIndex` of the current or next set has been running `loopT` seconds. */
  toLoop(loopIndex: number, loopT = 0): void {
    this.until(() => this.pond.phase === 'loop' && this.pond.loopIndex === loopIndex && this.pond.loopT >= loopT - 1e-9);
  }

  me(sid: string): PondSnapshotBody | undefined {
    return this.pond.snapshotFor(sid).bodies.find((b) => b.role === 'you');
  }

  kinds(e: PondEvent['kind']): Logged[] {
    return this.events.filter((l) => l.e.kind === e);
  }
}

const still: Input = { seq: 0, ax: 0, ay: 0, grab: false };

/** Input that brings a body to rest on `target`. */
function steerTo(b: PondSnapshotBody | undefined, target: Vec): Input {
  if (b === undefined) return still;
  const axis = (d: number, v: number): number => {
    const want = Math.max(-100, Math.min(100, d * 3));
    return Math.max(-1, Math.min(1, (want - v) / 40));
  };
  return { ...still, ax: axis(target.x - b.x, b.vx), ay: axis(target.y - b.y, b.vy) };
}

/** Open ice below seat 0: off the shore, clear of every pacer. */
const OPEN_SPOT: Vec = { x: 120, y: 168 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a set', () => {
  it('a set runs 3 loops of LOOP_SEC with REWIND_SEC rewinds then RESULTS_SEC results', () => {
    const h = new Harness({ recs: pacers(MILL) });
    h.pond.join(human('a'));
    const at = (sec: number): [string, number] => {
      h.to(sec);
      return [h.pond.phase, h.pond.loopIndex];
    };
    expect(at(1)).toEqual(['loop', 0]);
    expect(h.pond.loopT).toBeCloseTo(1, 5);
    expect(at(LOOP_SEC - 0.5)).toEqual(['loop', 0]);
    expect(at(LOOP_SEC + 0.5)).toEqual(['rewind', 0]);
    expect(at(LOOP_SEC + REWIND_SEC + 0.5)).toEqual(['loop', 1]);
    expect(h.pond.loopT).toBeCloseTo(0.5, 5);
    expect(at(2 * LOOP_SEC + REWIND_SEC + 0.5)).toEqual(['rewind', 1]);
    expect(at(2 * LOOP_SEC + 2 * REWIND_SEC + 0.5)).toEqual(['loop', 2]);
    expect(at(SET_SEC - 0.5)).toEqual(['loop', 2]);
    expect(h.results).toHaveLength(0);
    expect(at(SET_SEC + 0.5)).toEqual(['results', 2]);
    expect(h.results).toHaveLength(1);
    expect(at(SET_SEC + RESULTS_SEC - 0.5)).toEqual(['results', 2]);
    expect(at(SET_SEC + RESULTS_SEC + 0.5)).toEqual(['loop', 0]);
    expect(h.pond.loopT).toBeCloseTo(0.5, 5);
    expect(h.results).toHaveLength(1);
  });

  it('rewind restores bodies and presents but keeps the ice', () => {
    const h = new Harness({ recs: pacers(MILL) });
    h.pond.join(human('a'));
    h.to(10);
    const cell = cellOf({ x: 330, y: 250 });
    applyLoad(h.pond.world.ice, cell, BREAK_LOAD, 1);
    h.to(12);
    expect(h.pond.world.ice.stage[cell]).toBe(IceStage.Hole);
    h.toLoop(1);
    const snap = h.pond.snapshotFor('a');
    expect(snap.iceChanges).toContainEqual({ cell, stage: IceStage.Hole });
    expect(snap.bodies).toHaveLength(7);
    for (const b of snap.bodies) {
      const spawn = spawnOf(MILL, b.seat);
      expect(Math.hypot(b.x - spawn.x, b.y - spawn.y)).toBeLessThan(0.5);
      expect([b.alive, b.stack, b.gold]).toEqual([true, 0, false]);
    }
    expect(snap.presents).toHaveLength(MILL.drops.length);
    expect(snap.presents.every((p) => p.state === 'falling')).toBe(true);
  });

  it('loop 2 adds one self-echo per human, loop 3 adds two', () => {
    const h = new Harness({ recs: pacers(MILL) });
    h.pond.join(human('a'));
    h.to(1);
    expect(h.pond.join(human('b')).dropsInAtT).toBeCloseTo(1, 5);
    for (const loop of [0, 1, 2]) {
      h.toLoop(loop, 1);
      for (const sid of ['a', 'b']) {
        const snap = h.pond.snapshotFor(sid);
        expect(snap.bodies.filter((b) => b.role === 'self-echo')).toHaveLength(loop);
        expect(snap.bodies.filter((b) => b.role === 'you')).toHaveLength(1);
        expect(snap.bodies).toHaveLength(MAX_HUMANS_PER_POND + 2 * loop);
      }
    }
  });

  it('a new set starts with fresh ice and new strangers', () => {
    const second = LAYOUTS[1] as Layout;
    const h = new Harness({ recs: (call) => (call === 0 ? pacers(MILL, 'one-') : pacers(second, 'two-')) });
    h.pond.join(human('a'));
    h.to(5);
    const cell = cellOf({ x: 330, y: 250 });
    applyLoad(h.pond.world.ice, cell, BREAK_LOAD, 1);
    h.to(7);
    expect(h.pond.snapshotFor('a').iceChanges).toContainEqual({ cell, stage: IceStage.Hole });
    h.until(() => h.results.length === 1);
    expect(h.results[0]?.layoutId).toBe(MILL.id);
    expect(h.results[0]?.strangerOutcomes.map((o) => o.recordingId).sort()).toEqual(['one-2', 'one-3', 'one-4', 'one-5', 'one-6']);
    h.toLoop(0);
    expect(h.pond.layout.id).toBe(second.id);
    expect(h.pond.world.ice.stage.every((s) => s === IceStage.White)).toBe(true);
    expect(h.pond.world.ice.load.every((l) => l === 0)).toBe(true);
    expect(h.pond.snapshotFor('a').iceChanges).toContainEqual({ cell, stage: IceStage.White });
    expect(h.calls).toEqual([
      { layoutId: MILL.id, n: STRANGER_SEATS, exclude: ['va'], freeOrigins: [1, 2, 3, 4, 5, 6, 7] },
      { layoutId: second.id, n: STRANGER_SEATS, exclude: ['va'], freeOrigins: [1, 2, 3, 4, 5, 6, 7] },
    ]);
    // The new strangers start where the new recordings start, on the new layout.
    const rivals = h.pond.snapshotFor('a').bodies.filter((b) => b.role === 'rival');
    expect(rivals).toHaveLength(5);
    for (const b of rivals) {
      const spawn = spawnOf(second, b.seat);
      expect(Math.hypot(b.x - spawn.x, b.y - spawn.y)).toBeLessThan(0.5);
    }
  });

  it('asks the pool for one stranger fewer per extra human, excluding everyone in the pond', () => {
    const h = new Harness({ recs: pacers(MILL) });
    h.pond.join(human('a'));
    h.to(1);
    h.pond.join(human('b'));
    h.until(() => h.calls.length === 2);
    // Seats the humans hold (0 and 2) are not offered to strangers.
    expect(h.calls[1]).toEqual({ layoutId: (LAYOUTS[1] as Layout).id, n: STRANGER_SEATS - 1, exclude: ['va', 'vb'], freeOrigins: [1, 3, 4, 5, 6, 7] });
  });
});

describe('echoes', () => {
  it('self-echo deliveries score for their human', () => {
    const spawn = spawnOf(BARE, 0);
    const layout: Layout = { ...BARE, id: 'one-gift', drops: [{ t: 0.5, pos: { ...spawn }, value: 1 }] };
    const h = new Harness({ layout, recs: pacers(layout) });
    h.pond.join(human('a'));
    const script = (): void => {
      const t = h.pond.loopT;
      if (h.pond.loopIndex === 0) h.pond.input('a', { ...still, ay: t >= 1 && t < 1.4 ? -1 : 0 });
      else h.pond.input('a', { ...still, ax: 1 });
    };
    h.until(() => h.results.length === 1, SET_SEC + 1, script);
    const aId = h.events.find((l) => l.e.kind === 'scoop')?.e.bodyId;
    const delivers = h.kinds('deliver').map((l) => ({ loop: l.loopIndex, body: l.e.bodyId, by: l.e.byId, value: l.e.value }));
    expect(delivers[0]).toEqual({ loop: 0, body: aId, by: undefined, value: 1 });
    // From loop 2 on, the echo of the loop 1 run repeats the delivery and it counts for the human.
    expect(delivers.slice(1).map((d) => [d.loop, d.by, d.value])).toEqual([[1, aId, 1], [2, aId, 1]]);
    expect(delivers.slice(1).every((d) => d.body !== aId)).toBe(true);
    const result = h.results[0] as SetResult;
    // Idling where your echo will later idle too sinks it: those count as self-drowns.
    const drowned = h.kinds('selfDrown').filter((l) => l.e.byId === aId).length;
    expect(result.perHuman).toEqual([{ sessionId: 'a', visitorId: 'va', delivered: 3, bestSelf: 1, worstSelf: 2, selfDrowned: drowned, selves: 3 }]);
  });

  it('scoreFor is the points banked this set by the human and their echoes, and starts at 0 each set', () => {
    const spawn = spawnOf(BARE, 0);
    const layout: Layout = { ...BARE, id: 'one-gift', drops: [{ t: 0.5, pos: { ...spawn }, value: 1 }] };
    const h = new Harness({ layout, recs: pacers(layout) });
    h.pond.join(human('a'));
    expect(h.pond.scoreFor('a')).toBe(0);
    const seen: number[] = [];
    const script = (): void => {
      const t = h.pond.loopT;
      if (h.pond.loopIndex === 0) h.pond.input('a', { ...still, ay: t >= 1 && t < 1.4 ? -1 : 0 });
      else h.pond.input('a', { ...still, ax: 1 });
      const s = h.pond.scoreFor('a');
      if (seen.at(-1) !== s) seen.push(s);
    };
    h.until(() => h.results.length === 1, SET_SEC + 1, script);
    expect(seen).toEqual([0, 1, 2, 3]);
    h.until(() => h.pond.phase === 'loop', RESULTS_SEC + 1);
    expect(h.pond.scoreFor('a')).toBe(0);
    expect(h.pond.scoreFor('nobody')).toBe(0);
  });

  it('a self-echo falling into a hole the human made emits selfDrown', () => {
    const h = new Harness({ layout: BARE, recs: pacers(BARE) });
    h.pond.join(human('a'));
    // Every loop the human skates to the same open spot and waits: loop 1 loads it to the low 30s,
    // in loop 2 the human and its echo wait there together and break it.
    const go = (): void => h.pond.input('a', steerTo(h.me('a'), OPEN_SPOT));
    h.until(() => h.pond.phase === 'loop' && h.pond.loopIndex === 1 && h.pond.loopT > 0, 40, go);
    const aId = h.me('a')?.id;
    const echoId = h.pond.snapshotFor('a').bodies.find((b) => b.role === 'self-echo')?.id;
    h.until(() => h.pond.loopIndex === 1 && h.pond.loopT >= 12, 40, go);
    const drowns = h.kinds('selfDrown').map((l) => ({ loop: l.loopIndex, body: l.e.bodyId, by: l.e.byId, value: l.e.value }));
    expect(drowns).toEqual([{ loop: 1, body: echoId, by: aId, value: 0 }]);
    h.until(() => h.results.length === 1, SET_SEC, go);
    const all = h.kinds('selfDrown').filter((l) => l.setNo === 0);
    expect(h.results[0]?.perHuman[0]?.selfDrowned).toBe(all.length);
  });

  it('strangers repeat the same 35 s run every loop', () => {
    const from = spawnOf(BARE, 3);
    const runner = recording('runner', BARE.id, (t) => ({ x: from.x - 10 * t, y: from.y }));
    const h = new Harness({ layout: BARE, recs: [runner, ...pacers(BARE, 'p', [2, 4, 5, 6])] });
    h.pond.join(human('a'));
    const seen: { id: number; x: number; y: number }[] = [];
    for (const loop of [0, 1, 2]) {
      h.toLoop(loop, 10);
      const b = h.pond.snapshotFor('a').bodies.find((x) => x.seat === 3 && x.role === 'rival');
      expect(b).toBeDefined();
      seen.push({ id: b?.id ?? -1, x: b?.x ?? 0, y: b?.y ?? 0 });
    }
    for (const s of seen) {
      expect(s.id).toBe(seen[0]?.id);
      expect(Math.hypot(s.x - (from.x - 100), s.y - from.y)).toBeLessThan(12);
      expect(Math.hypot(s.x - (seen[0]?.x ?? 0), s.y - (seen[0]?.y ?? 0))).toBeLessThan(4);
    }
  });

  it('no stranger starts on a human spawn, and there is at most one stranger per origin seat', () => {
    // Two runs from seat 0 (the human's), two from seat 3, one from seat 5.
    const recs = [pacer('a0', MILL, 0), pacer('b0', MILL, 0), pacer('a3', MILL, 3), pacer('b3', MILL, 3), pacer('a5', MILL, 5)];
    const h = new Harness({ recs });
    h.pond.join(human('a'));
    const call = h.calls[0];
    expect(call?.freeOrigins).not.toContain(0);
    const spawn = spawnOf(MILL, 0);
    const strangers = h.pond.world.bodies.filter((b) => b.kind === 'stranger-echo');
    expect(strangers).toHaveLength(2);
    for (const b of strangers) expect(Math.hypot(b.pos.x - spawn.x, b.pos.y - spawn.y)).toBeGreaterThanOrEqual(24);
    const origins = strangers.map((b) => b.seat);
    expect(new Set(origins).size).toBe(origins.length);
    // Each stranger sits in the seat its run was recorded from: its own spawn and its own sled.
    for (const b of strangers) {
      const own = spawnOf(MILL, b.seat);
      expect(Math.hypot(b.pos.x - own.x, b.pos.y - own.y)).toBeLessThan(24);
      expect(b.sledPos).toEqual(MILL.sleds[b.seat]);
    }
    // The seats left over are bots, never a stranger moved onto someone else's spawn.
    expect(h.pond.world.bodies.filter((b) => b.kind === 'bot')).toHaveLength(STRANGER_SEATS - 2);
  });

  it('the roster labels your echoes with the loop they replay, and nobody else gets a label', () => {
    const h = new Harness({ recs: pacers(MILL) });
    h.pond.join(human('a'));
    h.toLoop(2, 0.1);
    const roster = h.pond.rosterFor('a');
    expect(roster.filter((r) => r.role === 'self-echo').map((r) => r.loop).sort()).toEqual([1, 2]);
    expect(roster.filter((r) => r.role !== 'self-echo').every((r) => r.loop === undefined)).toBe(true);
  });

  it("a solo human's seat varies across sets", () => {
    const h = new Harness({ soloSeat: 'random', seed: 11 });
    h.pond.join(human('a'));
    const seats: number[] = [];
    for (let set = 0; set < 5; set++) {
      seats.push(h.pond.rosterFor('a').find((r) => r.role === 'you')?.seat ?? -1);
      h.until(() => h.results.length === set + 1, SET_SEC + 1);
      h.until(() => h.pond.phase === 'loop', RESULTS_SEC + 1);
    }
    expect(seats.every((s) => s >= 0 && s < MILL.spawns.length)).toBe(true);
    for (let i = 1; i < seats.length; i++) expect(seats[i]).not.toBe(seats[i - 1]);
    // Five whole sets of simulation: about 4 s alone, more with the other files running beside it.
  }, 20_000);

  it('a stranger trapped by a hole the human made emits trap with byId of the human', () => {
    // A stranger who stood still on open ice; this human skates over and waits beside it until it breaks.
    const h = new Harness({ layout: BARE, recs: [statue('rock', BARE.id, OPEN_SPOT), ...pacers(BARE, 'p', [2, 3, 4, 5])] });
    h.pond.join(human('a'));
    const go = (): void => h.pond.input('a', steerTo(h.me('a'), OPEN_SPOT));
    h.to(0.1, go);
    const aId = h.me('a')?.id;
    const rockId = h.pond.world.bodies.find((b) => b.kind === 'stranger-echo' && b.pos.x === OPEN_SPOT.x && b.pos.y === OPEN_SPOT.y)?.id;
    expect(rockId).toBeDefined();
    h.until(() => h.pond.loopT >= 20, 25, go);
    const traps = h.kinds('trap').map((l) => ({ loop: l.loopIndex, body: l.e.bodyId, by: l.e.byId }));
    expect(traps).toEqual([{ loop: 0, body: rockId, by: aId }]);
  });

  it('a laden body standing on its spawn for a whole loop never breaks it', () => {
    const spawn = spawnOf(BARE, 0);
    const layout: Layout = { ...BARE, id: 'gift-at-spawn', drops: [{ t: 0.5, pos: { ...spawn }, value: 1 }] };
    const h = new Harness({ layout, recs: pacers(layout) });
    h.pond.join(human('a'));
    h.toLoop(0, 1);
    expect(h.me('a')?.stack).toBe(1);
    h.toLoop(0, LOOP_SEC - 0.1);
    expect(h.me('a')?.alive).toBe(true);
    expect(h.pond.world.ice.stage[cellOf(spawn)]).toBe(IceStage.Grey);
    expect(h.kinds('fall')).toEqual([]);
  });

  it('spawns and sleds are never holes, even in loop 3', () => {
    const h = new Harness({ layout: BARE, recs: pacers(BARE) });
    h.pond.join(human('a'));
    h.toLoop(2, 1);
    const mine = h.pond.snapshotFor('a').bodies.filter((b) => b.role !== 'rival');
    expect(mine).toHaveLength(3);
    expect(mine.every((b) => b.alive)).toBe(true);
    for (const p of [...BARE.spawns, ...BARE.sleds]) {
      expect(h.pond.world.ice.stage[cellOf(p)]).toBeLessThanOrEqual(IceStage.Grey);
    }
    expect(h.kinds('fall')).toEqual([]);
  });

  it('a stranger taking the gold keeps the time zone of the human it took it from', () => {
    const spot = { x: 328, y: 200 };
    const layout: Layout = { ...BARE, id: 'gold-only', drops: [{ t: 2, pos: spot, value: GOLD_VALUE }] };
    const h = new Harness({ layout, recs: [statue('taker', layout.id, spot), ...pacers(layout, 'p', [3, 4, 5, 6])] });
    h.pond.join(human('a', { tzOffsetMin: 0 }));
    h.pond.join(human('b', { tzOffsetMin: 420 }));
    h.to(1);
    const bId = h.me('b')?.id as number;
    h.pond.world.scores.set(bId, 3); // b leads when the gold goes
    let goldAt = 0;
    h.until(() => h.kinds('scoop').length > 0, 5, () => {
      goldAt = h.nowMs;
    });
    h.until(() => h.results.length === 1);
    const outcomes = h.results[0]?.strangerOutcomes ?? [];
    expect(outcomes.find((o) => o.recordingId === 'taker')).toMatchObject({
      recordingId: 'taker', tookGold: true, goldFrom: { tzOffsetMin: 420, atMs: goldAt },
    });
    expect(outcomes.filter((o) => o.recordingId !== 'taker').every((o) => o.goldFrom === null && !o.tookGold)).toBe(true);
  });

  it('with one human, gold taken is taken from that human', () => {
    const spot = { x: 328, y: 200 };
    const layout: Layout = { ...BARE, id: 'gold-only', drops: [{ t: 2, pos: spot, value: GOLD_VALUE }] };
    const h = new Harness({ layout, recs: [statue('taker', layout.id, spot)] });
    h.pond.join(human('a', { tzOffsetMin: -300 }));
    h.until(() => h.results.length === 1);
    expect(h.results[0]?.strangerOutcomes[0]?.goldFrom?.tzOffsetMin).toBe(-300);
  });
});

describe('strangers and bots', () => {
  it('bot seats say the pool is still small only when the pool is known to be empty', () => {
    const empty = new Harness({ recs: [], knownEmpty: true });
    empty.pond.join(human('a'));
    empty.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    const emptyInfo = empty.pond.pendingReveals()[0]?.info ?? [];
    expect(emptyInfo).toHaveLength(STRANGER_SEATS);
    expect(emptyInfo.every((i) => i.kind === 'bot' && i.poolEmpty)).toBe(true);

    // Recordings exist, but none came back usable (a slow load, or every run filtered out): plain bots.
    const unknown = new Harness({ recs: [], knownEmpty: false });
    unknown.pond.join(human('a'));
    unknown.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    const info = unknown.pond.pendingReveals()[0]?.info ?? [];
    expect(info).toHaveLength(STRANGER_SEATS);
    expect(info.every((i) => i.kind === 'bot' && !i.poolEmpty)).toBe(true);
  });

  it('with an empty pool every stranger seat is a bot', () => {
    const h = new Harness({ recs: [] });
    h.pond.join(human('a'));
    h.to(0.5);
    const kinds = h.pond.world.bodies.map((b) => b.kind).sort();
    expect(kinds).toEqual(['bot', 'bot', 'bot', 'bot', 'bot', 'human']);
    const roster = h.pond.rosterFor('a');
    const rivals = roster.filter((r) => r.role !== 'you');
    expect(rivals).toHaveLength(5);
    expect(rivals.every((r) => r.role === 'rival' && PERSONA_NAMES.has(r.name))).toBe(true);
    expect(new Set(rivals.map((r) => r.name)).size).toBe(5);
    h.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    const reveals = h.pond.pendingReveals();
    expect(reveals).toHaveLength(1);
    expect(reveals[0]?.sessionId).toBe('a');
    expect(reveals[0]?.info.map((i) => i.kind)).toEqual(['bot', 'bot', 'bot', 'bot', 'bot']);
  });

  it('a pool that throws still fills every stranger seat with a bot', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = new Harness({ throws: true });
    h.pond.join(human('a'));
    h.to(1);
    expect(h.pond.world.bodies.filter((b) => b.kind === 'bot')).toHaveLength(STRANGER_SEATS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('snapshots never reveal what a rival is before the reveal', () => {
    const goldId = MILL.drops.findIndex((d) => d.value === GOLD_VALUE) + 1;
    const created = 1_764_900_000_000;
    const kat = pacer('kat', MILL, 4, [{ t: 26, kind: 'scoop', presentId: goldId }], {
      createdAt: created, tzOffsetMin: -60, country: 'PT', initials: 'KAT',
    });
    const jo = pacer('jo', MILL, 2, [], { createdAt: created + 5, tzOffsetMin: 420, country: null, initials: null });
    const h = new Harness({ recs: [jo, kat] });
    h.pond.join(human('a'));
    let checked = 0;
    h.until(() => h.kinds('reveal').length > 0, LOOP_SEC + REWIND_SEC + LOOP_SEC, () => {
      if (h.ticks % 15 !== 0) return;
      const snap: PondSnapshot = h.pond.snapshotFor('a');
      const truth = new Map(h.pond.world.bodies.map((b) => [b.id, b.kind]));
      const roles = new Map<string, Set<string>>();
      for (const b of snap.bodies) {
        const kind = truth.get(b.id) ?? 'missing';
        roles.set(kind, (roles.get(kind) ?? new Set()).add(b.role));
      }
      // Bots and recordings look the same: both are just rivals.
      expect([...(roles.get('bot') ?? [])]).toEqual(['rival']);
      expect([...(roles.get('stranger-echo') ?? [])]).toEqual(['rival']);
      expect(roles.get('missing')).toBeUndefined();
      const roster = JSON.stringify(h.pond.rosterFor('a'));
      expect(roster).not.toMatch(/KAT|PT|bot|record|stranger|1764/);
      expect(h.pond.pendingReveals()).toEqual([]);
      checked += 1;
    });
    expect(checked).toBeGreaterThan(100);
    const reveal = h.kinds('reveal');
    expect(reveal).toHaveLength(1);
    expect(reveal[0]?.loopIndex).toBe(1);
    expect(reveal[0]?.loopT).toBeCloseTo(REVEAL_FALLBACK_SEC, 1);
    expect(reveal[0]?.e.bodyId).toBe(h.me('a')?.id);
    const [mine] = h.pond.pendingReveals();
    expect(mine?.sessionId).toBe('a');
    const info = mine?.info ?? [];
    const bodyAt = (seat: number) => h.pond.world.bodies.find((b) => b.seat === seat)?.id;
    // The stranger who goes for the gold flips first; then the rest by seat.
    expect(info[0]).toEqual({ seat: 4, bodyId: bodyAt(4), kind: 'recording', createdAt: created, tzOffsetMin: -60, country: 'PT', initials: 'KAT' });
    expect(info.slice(1)).toEqual([
      { seat: 1, bodyId: bodyAt(1), kind: 'bot', poolEmpty: false },
      { seat: 2, bodyId: bodyAt(2), kind: 'recording', createdAt: created + 5, tzOffsetMin: 420, country: null, initials: null },
      { seat: 3, bodyId: bodyAt(3), kind: 'bot', poolEmpty: false },
      { seat: 5, bodyId: bodyAt(5), kind: 'bot', poolEmpty: false },
    ]);
    expect(info.every((i) => typeof i.bodyId === 'number')).toBe(true);
    h.until(() => h.results.length === 1);
    expect(h.kinds('reveal')).toHaveLength(1);
    expect(h.pond.pendingReveals()).toEqual([]);
  });

  it('the reveal fires on the first mime the client saw in loop 2, and only then', () => {
    const ghost = pacer('ghost', BARE, 2, [{ t: 5, kind: 'scoop', presentId: 999 }]);
    const h = new Harness({ layout: BARE, recs: [ghost, ...pacers(BARE, 'p', [3, 4, 5, 6])] });
    h.pond.join(human('a'));
    h.to(0.1);
    const ghostId = h.pond.world.bodies.find((b) => b.kind === 'stranger-echo' && b.seat === 2)?.id as number;
    const otherId = h.pond.world.bodies.find((b) => b.kind === 'stranger-echo' && b.seat === 3)?.id as number;
    h.toLoop(0, 6);
    expect(h.kinds('mime').map((l) => l.e.bodyId)).toEqual([ghostId]);
    h.pond.noteMimeSeen('a', ghostId); // loop 1: ignored
    h.toLoop(1, 4);
    h.pond.noteMimeSeen('a', ghostId); // has not mimed yet this loop: ignored
    h.pond.noteMimeSeen('a', otherId); // never mimes: ignored
    h.toLoop(1, 5.5);
    expect(h.kinds('reveal')).toHaveLength(0);
    h.pond.noteMimeSeen('a', otherId);
    h.toLoop(1, 5.7);
    expect(h.kinds('reveal')).toHaveLength(0);
    h.pond.noteMimeSeen('a', ghostId);
    h.tick();
    expect(h.kinds('reveal')).toHaveLength(1);
    expect(h.pond.pendingReveals()).toHaveLength(1);
  });
});

describe('joining', () => {
  it('a newcomer drops in at the next loop boundary', () => {
    const recs = pacers(MILL).slice(0, 3); // seats 2, 3, 4 are strangers; 1 and 5 are bots
    const h = new Harness({ recs });
    h.pond.join(human('a'));
    h.to(10);
    const kindAt = (seat: number) => h.pond.world.bodies.find((b) => b.seat === seat)?.kind;
    const b = h.pond.join(human('b'));
    expect(kindAt(b.seat)).toBe('bot');
    expect(b.dropsInAtT).toBeCloseTo(LOOP_SEC + REWIND_SEC, 5);
    const c = h.pond.join(human('c'));
    expect(kindAt(c.seat)).toBe('bot');
    const d = h.pond.join(human('d'));
    expect(kindAt(d.seat)).toBe('stranger-echo');
    expect(new Set([0, b.seat, c.seat, d.seat]).size).toBe(4);
    expect(h.pond.freeSeats()).toBe(MAX_HUMANS_PER_POND - 4);
    expect(h.pond.humanCount()).toBe(4);
    h.pond.leave('d'); // never dropped in: the seat is free again
    expect(h.pond.freeSeats()).toBe(MAX_HUMANS_PER_POND - 3);

    const before = h.pond.snapshotFor('b');
    expect(before.bodies.some((x) => x.role === 'you')).toBe(false);
    expect(before.bodies).toHaveLength(MAX_HUMANS_PER_POND);
    h.until(() => h.sec >= b.dropsInAtT - DT / 2);
    expect(h.pond.phase).toBe('loop');
    expect(h.pond.loopIndex).toBe(1);
    const me = h.me('b');
    expect(me?.seat).toBe(b.seat);
    const spawn = spawnOf(MILL, b.seat);
    expect(Math.hypot((me?.x ?? 0) - spawn.x, (me?.y ?? 0) - spawn.y)).toBeLessThan(0.5);
    expect(kindAt(d.seat)).toBe('stranger-echo');
  });

  it('dropsInAtT is the start of the next loop from every phase', () => {
    const h = new Harness({ recs: pacers(MILL) });
    expect(h.pond.join(human('a')).dropsInAtT).toBe(0);
    h.to(2);
    expect(h.pond.join(human('b')).dropsInAtT).toBeCloseTo(2, 5); // first 3 s of a fresh set
    h.to(LOOP_SEC + 1);
    expect(h.pond.phase).toBe('rewind');
    expect(h.pond.join(human('c')).dropsInAtT).toBeCloseTo(LOOP_SEC + REWIND_SEC, 5);
    h.to(2 * LOOP_SEC + 2 * REWIND_SEC + 4);
    expect(h.pond.join(human('d')).dropsInAtT).toBeCloseTo(SET_SEC + RESULTS_SEC, 5);
    h.to(SET_SEC + 1);
    expect(h.pond.phase).toBe('results');
    const e = h.pond.join(human('e'));
    expect(e.dropsInAtT).toBeCloseTo(SET_SEC + RESULTS_SEC, 5);
    h.to(SET_SEC + RESULTS_SEC + 0.1);
    for (const sid of ['a', 'b', 'c', 'd', 'e']) expect(h.me(sid)).toBeDefined();
  });

  it('a seventh human is refused', () => {
    const h = new Harness({ recs: [] });
    for (const sid of ['a', 'b', 'c', 'd', 'e', 'f']) h.pond.join(human(sid));
    expect(h.pond.freeSeats()).toBe(0);
    expect(() => h.pond.join(human('g'))).toThrow();
  });

  it('a loop-1 run that shows no play is never kept for the pool', () => {
    const h = new Harness({ layout: BARE, recs: [] });
    h.pond.join(human('idle'));
    h.pond.join(human('skater'));
    const { x: sx, y: sy } = spawnOf(BARE, 0);
    h.until(() => h.results.length === 1, SET_SEC, () => {
      const me = h.me('skater');
      if (h.pond.phase !== 'loop' || me === undefined) return;
      // Out 80 px from the spawn and back, over and over: five cells each way.
      const out = Math.floor(h.pond.loopT / 4) % 2 === 0;
      h.pond.input('skater', steerTo(me, out ? { x: sx + 80, y: sy + 80 } : { x: sx + 10, y: sy + 10 }));
    });
    const result = h.results[0] as SetResult;
    expect(result.recordings.map((r) => r.visitorId)).toEqual(['vskater']);
    // Both still get their set results.
    expect(result.perHuman.map((p) => p.visitorId).sort()).toEqual(['vidle', 'vskater']);
  });

  it("a late joiner's recording is the first full loop they played", () => {
    const h = new Harness({ layout: BARE, recs: pacers(BARE).slice(0, 4) });
    h.pond.join(human('a'));
    h.to(10);
    const { seat } = h.pond.join(human('b', { tzOffsetMin: 420, country: 'ID' }));
    const spawn = spawnOf(BARE, seat);
    const centre = { x: 320, y: 192 };
    const len = Math.hypot(centre.x - spawn.x, centre.y - spawn.y);
    const a0 = spawnOf(BARE, 0);
    h.until(() => h.results.length === 1, SET_SEC, () => {
      // 'a' skates out in loop 1 too, so that run shows play and is kept.
      if (h.pond.phase === 'loop' && h.pond.loopIndex === 0) h.pond.input('a', steerTo(h.me('a'), { x: a0.x + 80, y: a0.y + 80 }));
      if (h.pond.phase !== 'loop' || h.me('b') === undefined) return;
      const go = h.pond.loopIndex === 1 && h.pond.loopT < 1.5;
      h.pond.input('b', { ...still, ax: go ? (centre.x - spawn.x) / len : 0, ay: go ? (centre.y - spawn.y) / len : 0 });
    });
    const recs = (h.results[0] as SetResult).recordings;
    expect(recs.map((r) => r.visitorId).sort()).toEqual(['va', 'vb']);
    const rec = recs.find((r) => r.visitorId === 'vb') as Recording;
    expect(rec.layoutId).toBe(BARE.id);
    expect([rec.tzOffsetMin, rec.country, rec.initials]).toEqual([420, 'ID', null]);
    expect(rec.frames.length).toBe(2 * LOOP_SEC * RECORD_HZ);
    const at = (sec: number): Vec => ({ x: (rec.frames[2 * sec * RECORD_HZ] ?? 0) / 4, y: (rec.frames[2 * sec * RECORD_HZ + 1] ?? 0) / 4 });
    expect(Math.hypot(at(0).x - spawn.x, at(0).y - spawn.y)).toBeLessThan(1);
    // Only the loop-2 run moved away from the spawn; loop 3 stood still.
    expect(Math.hypot(at(5).x - spawn.x, at(5).y - spawn.y)).toBeGreaterThan(60);
    expect(h.results[0]?.perHuman.map((p) => p.visitorId).sort()).toEqual(['va', 'vb']);
  });

  it('dropped human seat is held for SEAT_HOLD_SEC under bot control, then freed', () => {
    const h = new Harness({ recs: [], knownEmpty: true });
    h.pond.join(human('a'));
    h.to(1);
    const { seat } = h.pond.join(human('b', { name: 'Bo' }));
    h.to(5);
    const bId = h.me('b')?.id as number;
    h.pond.leave('b');
    expect(h.pond.humanCount()).toBe(2);
    const at = { ...(h.pond.world.bodies.find((x) => x.id === bId)?.pos as Vec) };
    h.to(8);
    const now = h.pond.world.bodies.find((x) => x.id === bId);
    expect(Math.hypot((now?.pos.x ?? 0) - at.x, (now?.pos.y ?? 0) - at.y)).toBeGreaterThan(1);
    const back = h.pond.join(human('b', { name: 'Bo' }));
    expect(back).toEqual({ seat, dropsInAtT: expect.closeTo(8, 5) });
    expect(h.me('b')?.id).toBe(bId);

    h.to(10);
    h.pond.leave('b');
    h.to(10 + SEAT_HOLD_SEC - 0.5);
    expect(h.pond.humanCount()).toBe(2);
    expect(h.pond.rosterFor('a').find((r) => r.seat === seat)?.name).toBe('Bo');
    h.to(10 + SEAT_HOLD_SEC + 0.5);
    expect(h.pond.humanCount()).toBe(1);
    expect(h.pond.freeSeats()).toBe(MAX_HUMANS_PER_POND - 1);
    const entry = h.pond.rosterFor('a').find((r) => r.seat === seat);
    expect(entry?.bodyId).toBe(bId);
    expect(PERSONA_NAMES.has(entry?.name ?? '')).toBe(true);
    expect(h.pond.world.bodies.find((x) => x.id === bId)?.kind).toBe('bot');
    expect(() => h.pond.snapshotFor('b')).toThrow();
    h.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    const info = h.pond.pendingReveals()[0]?.info ?? [];
    // A person left this seat: the pool being empty is not why it is a bot now.
    expect(info.find((i) => i.seat === seat)).toEqual({ seat, bodyId: bId, kind: 'bot', poolEmpty: false });
    // Coming back after the hold is a fresh join.
    expect(h.pond.join(human('b', { name: 'Bo' })).dropsInAtT).toBeGreaterThan(h.sec);
  });
});

describe('reveal corrections and bot perception', () => {
  it('a hold that expires after the reveal flips that seat back to bot', () => {
    const h = new Harness({ recs: pacers(MILL).slice(0, 4) }); // strangers on 2..5, a bot on 1
    h.pond.join(human('a'));
    h.to(1);
    const { seat } = h.pond.join(human('b'));
    h.to(2);
    const bId = h.me('b')?.id as number;
    h.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    const first = h.pond.pendingReveals();
    expect(first.find((r) => r.sessionId === 'a')?.info.find((i) => i.seat === seat)).toEqual({ seat, bodyId: bId, kind: 'human' });
    h.pond.leave('b');
    const leftAt = h.sec;
    h.to(leftAt + SEAT_HOLD_SEC - 0.5);
    expect(h.pond.pendingReveals()).toEqual([]); // still a person, only away
    h.to(leftAt + SEAT_HOLD_SEC + 0.5);
    expect(h.pond.pendingReveals()).toEqual([{ sessionId: 'a', info: [{ seat, bodyId: bId, kind: 'bot', poolEmpty: false }] }]);
  });

  it('a newcomer dropping in at the loop-3 boundary corrects the tag for every revealed human', () => {
    const h = new Harness({ recs: pacers(MILL).slice(0, 3) }); // strangers on 2, 3, 4; bots on 1, 5
    h.pond.join(human('a'));
    h.to(1);
    h.pond.join(human('c')); // takes bot seat 1
    h.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    expect(h.pond.pendingReveals().map((r) => r.sessionId).sort()).toEqual(['a', 'c']);
    const kindAt = (seat: number) => h.pond.world.bodies.find((b) => b.seat === seat)?.kind;
    const b = h.pond.join(human('b'));
    const d = h.pond.join(human('d'));
    expect([kindAt(b.seat), kindAt(d.seat)]).toEqual(['bot', 'stranger-echo']);
    h.toLoop(2);
    const bId = h.me('b')?.id;
    const dId = h.me('d')?.id;
    const got = h.pond.pendingReveals();
    const want = ['a', 'c'].flatMap((sessionId) => [
      { sessionId, info: [{ seat: b.seat, bodyId: bId, kind: 'human' }] },
      { sessionId, info: [{ seat: d.seat, bodyId: dId, kind: 'human' }] },
    ]);
    expect(got).toHaveLength(want.length);
    expect(got).toEqual(expect.arrayContaining(want));
  });

  it('a revealed human who reconnects gets the whole reveal again', () => {
    const h = new Harness({ recs: [] });
    h.pond.join(human('a'));
    h.toLoop(1, REVEAL_FALLBACK_SEC + 0.1);
    const [first] = h.pond.pendingReveals();
    h.pond.leave('a');
    h.to(h.sec + 2);
    h.pond.join(human('a'));
    expect(h.pond.pendingReveals()).toEqual([first]);
  });

  it('resync for an unknown session is a no-op', () => {
    const h = new Harness({ recs: [] });
    expect(() => h.pond.resync('nobody')).not.toThrow();
    h.pond.join(human('a'));
    expect(() => h.pond.resync('nobody')).not.toThrow();
  });

  it('every loop starts the bots with a fresh view and fresh claims', () => {
    const brains = vi.mocked(createBotBrain);
    const push = vi.spyOn(DelayedView.prototype, 'push');
    const h = new Harness({ recs: [] });
    h.pond.join(human('a'));
    h.toLoop(0, 1);
    const claims0 = brains.mock.calls.slice(-STRANGER_SEATS).map((c) => c[2]);
    expect(new Set(claims0).size).toBe(1);
    const views0 = new Set(push.mock.contexts);
    expect(views0.size).toBe(1);
    h.until(() => h.pond.phase === 'rewind'); // nothing is perceived or built while rewinding
    brains.mockClear();
    push.mockClear();
    h.toLoop(1, 0.5);
    const claims1 = brains.mock.calls.map((c) => c[2]);
    expect(claims1).toHaveLength(STRANGER_SEATS);
    expect(new Set(claims1).size).toBe(1);
    expect(claims1[0]).not.toBe(claims0[0]);
    const views1 = new Set(push.mock.contexts);
    expect(views1.size).toBe(1);
    expect([...views1].some((v) => views0.has(v))).toBe(false);
  });

  it('recordings the pool should not have returned become bots, with one warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const good = pacer('good', MILL, 2);
    const lost = pacer('lost', LAYOUTS[1] as Layout, 3);
    const noEvents = { ...pacer('bad', MILL, 4), events: null as unknown as RecordedEvent[] };
    const mine = pacer('mine', MILL, 5, [], { visitorId: 'va' });
    const h = new Harness({ recs: [good, lost, noEvents, mine], raw: true });
    h.pond.join(human('a'));
    h.to(0.5);
    expect(h.pond.world.bodies.map((b) => b.kind).sort()).toEqual(['bot', 'bot', 'bot', 'bot', 'human', 'stranger-echo']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ evt: 'pond.strangers.dropped', dropped: 3 });
  });
});

describe('per-viewer snapshots', () => {
  it('ice changes are per viewer, with everything on the first snapshot and after resync', () => {
    const h = new Harness({ layout: BARE, recs: pacers(BARE) });
    h.pond.join(human('a'));
    h.to(0.5);
    const cell = cellOf({ x: 330, y: 250 });
    expect(h.pond.snapshotFor('a').iceChanges).toEqual([]);
    applyLoad(h.pond.world.ice, cell, HAIRLINE_LOAD, 1);
    expect(h.pond.snapshotFor('a').iceChanges).toEqual([{ cell, stage: IceStage.Hairline }]);
    expect(h.pond.snapshotFor('a').iceChanges).toEqual([]);
    h.to(10);
    h.pond.join(human('b'));
    expect(h.pond.snapshotFor('b').iceChanges).toContainEqual({ cell, stage: IceStage.Hairline });
    h.pond.resync('a');
    const again = h.pond.snapshotFor('a').iceChanges;
    expect(again).toContainEqual({ cell, stage: IceStage.Hairline });
    expect(again.every((c) => c.stage !== IceStage.White)).toBe(true);
    expect(again.every((c) => c.cell >= 0 && c.cell < GRID_W * GRID_H)).toBe(true);
  });

  it('acks the last input and keeps names out of the snapshot', () => {
    const h = new Harness({ layout: BARE, recs: pacers(BARE) });
    h.pond.join(human('a', { name: 'Arief' }));
    h.pond.input('a', { seq: 41, ax: 1, ay: 0, grab: false });
    h.tick();
    const snap = h.pond.snapshotFor('a');
    expect(snap.ackSeq).toBe(41);
    expect(snap.serverT).toBeCloseTo(DT, 9);
    expect(JSON.stringify(snap)).not.toContain('Arief');
    expect(h.pond.rosterFor('a').find((r) => r.role === 'you')?.name).toBe('Arief');
  });
});

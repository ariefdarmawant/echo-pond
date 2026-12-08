import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeSnapshot } from '../src/shared/codec';
import type { PondSnapshot, PondSnapshotBody } from '../src/shared/codec';
import { SIM_HZ } from '../src/shared/constants';
import { IceStage } from '../src/shared/ice';
import { step } from '../src/shared/step';
import type { PondState } from '../src/shared/step';
import { createIce } from '../src/shared/ice';
import { GRID_H, GRID_W } from '../src/shared/constants';
import type { Body, Input } from '../src/shared/types';
import { INTERP_DELAY_MS, IceTimeline, InterpBuffer } from '../src/client/interp';
import { Predictor, SNAP_PX, reconcile, skateStep } from '../src/client/predict';
import { RttMeter, connect, persistentId } from '../src/client/net';
import type { NetStatus } from '../src/client/net';

const DT = 1 / SIM_HZ;

function body(over: Partial<PondSnapshotBody> = {}): PondSnapshotBody {
  return { id: 1, seat: 0, role: 'you', x: 100, y: 100, vx: 0, vy: 0, stack: 0, gold: false, alive: true, tugTarget: -1, ...over };
}

function snap(over: Partial<PondSnapshot> = {}): PondSnapshot {
  return { serverT: 1, phase: 'loop', loopIndex: 0, loopT: 1, ackSeq: 0, bodies: [body()], presents: [], iceChanges: [], ...over };
}

const input = (seq: number, ax = 0, ay = 0, grab = false): Input => ({ seq, ax, ay, grab });

describe('InterpBuffer', () => {
  it('interp samples between two snapshots linearly', () => {
    const buf = new InterpBuffer();
    buf.push(snap({ serverT: 1, loopT: 1, bodies: [body({ x: 100, y: 50 })] }), 1000);
    buf.push(snap({ serverT: 1.05, loopT: 1.05, bodies: [body({ x: 110, y: 70 })] }), 1050);
    const s = buf.sample(1025 + INTERP_DELAY_MS);
    expect(s).not.toBeNull();
    expect(s?.bodies[0]?.x).toBeCloseTo(105);
    expect(s?.bodies[0]?.y).toBeCloseTo(60);
    expect(s?.loopT).toBeCloseTo(1.025);
    expect(s?.serverT).toBeCloseTo(1.025);
  });

  it('samples on the server clock, so a late packet does not bend the timeline', () => {
    const buf = new InterpBuffer();
    buf.push(snap({ serverT: 1, bodies: [body({ x: 0 })] }), 1000);
    // Arrives 30 ms late: still 50 ms of server time after the first.
    buf.push(snap({ serverT: 1.05, bodies: [body({ x: 50 })] }), 1080);
    // Timing by arrival would give 6.25; the offset only relaxes a little toward the slow packet.
    const x = buf.sample(1010 + INTERP_DELAY_MS)?.bodies[0]?.x ?? NaN;
    expect(Math.abs(x - 10)).toBeLessThan(1);
  });

  it('holds the newest frame instead of extrapolating past it, and the oldest before it', () => {
    const buf = new InterpBuffer();
    buf.push(snap({ serverT: 1, bodies: [body({ x: 0 })] }), 1000);
    buf.push(snap({ serverT: 1.05, bodies: [body({ x: 50 })] }), 1050);
    expect(buf.sample(5000)?.bodies[0]?.x).toBe(50);
    expect(buf.sample(0)?.bodies[0]?.x).toBe(0);
    expect(new InterpBuffer().sample(1000)).toBeNull();
  });

  it('snaps a body that jumped (a rewind) instead of sliding it across the pond', () => {
    const buf = new InterpBuffer();
    buf.push(snap({ serverT: 1, bodies: [body({ x: 600, y: 300 })] }), 1000);
    buf.push(snap({ serverT: 1.05, bodies: [body({ x: 40, y: 40 })] }), 1050);
    const early = buf.sample(1010 + INTERP_DELAY_MS)?.bodies[0];
    const late = buf.sample(1040 + INTERP_DELAY_MS)?.bodies[0];
    expect(early?.x).toBe(600);
    expect(late?.x).toBe(40);
  });

  it('takes discrete fields from the older frame and adds bodies that appear', () => {
    const buf = new InterpBuffer();
    buf.push(snap({ serverT: 1, bodies: [body({ stack: 0 })] }), 1000);
    buf.push(snap({ serverT: 1.05, bodies: [body({ stack: 2 }), body({ id: 2, role: 'rival', x: 300 })] }), 1050);
    const s = buf.sample(1020 + INTERP_DELAY_MS);
    expect(s?.bodies.find((b) => b.id === 1)?.stack).toBe(0);
    expect(s?.bodies.find((b) => b.id === 2)?.x).toBe(300);
  });

  it('resync drops frames older than the newest', () => {
    const buf = new InterpBuffer();
    for (let i = 0; i < 10; i++) buf.push(snap({ serverT: 1 + i * 0.05, bodies: [body({ x: i * 10 })] }), 1000 + i * 50);
    buf.resync();
    expect(buf.size).toBe(1);
    // Whatever the render clock says, the view is the newest frame, not a backlog replay.
    expect(buf.sample(1000 + INTERP_DELAY_MS)?.bodies[0]?.x).toBe(90);
    expect(buf.sample(1450)?.bodies[0]?.x).toBe(90);
    // New frames interpolate from there.
    buf.push(snap({ serverT: 1.5, bodies: [body({ x: 100 })] }), 1500);
    expect(buf.sample(1475 + INTERP_DELAY_MS)?.bodies[0]?.x).toBeCloseTo(95);
  });

  it('keeps a bounded backlog while nothing samples (a hidden tab)', () => {
    const buf = new InterpBuffer();
    for (let i = 0; i < 2000; i++) buf.push(snap({ serverT: i * 0.05 }), i * 50);
    expect(buf.size).toBeLessThanOrEqual(64);
  });

  it('clear forgets the clock, for a new connection whose server clock restarts', () => {
    const buf = new InterpBuffer();
    buf.push(snap({ serverT: 500, bodies: [body({ x: 1 })] }), 1000);
    buf.clear();
    buf.push(snap({ serverT: 0.1, bodies: [body({ x: 2 })] }), 2000);
    buf.push(snap({ serverT: 0.15, bodies: [body({ x: 4 })] }), 2050);
    expect(buf.sample(2025 + INTERP_DELAY_MS)?.bodies[0]?.x).toBeCloseTo(3);
  });
});

describe('IceTimeline', () => {
  it('applies ice changes when the render clock reaches them, and flush applies all', () => {
    const ice = new IceTimeline(GRID_W * GRID_H);
    ice.push(1, [{ cell: 5, stage: IceStage.Grey }], false);
    ice.push(2, [{ cell: 5, stage: IceStage.Hole }], false);
    ice.advanceTo(0.5);
    expect(ice.stage[5]).toBe(IceStage.White);
    ice.advanceTo(1.2);
    expect(ice.stage[5]).toBe(IceStage.Grey);
    ice.flush();
    expect(ice.stage[5]).toBe(IceStage.Hole);
  });

  it('a reset entry clears the old ice at its own time, not before', () => {
    const ice = new IceTimeline(GRID_W * GRID_H);
    ice.push(1, [{ cell: 5, stage: IceStage.Hole }], false);
    ice.flush();
    ice.push(3, [{ cell: 9, stage: IceStage.Hairline }], true);
    ice.advanceTo(2);
    expect(ice.stage[5]).toBe(IceStage.Hole);
    ice.advanceTo(3);
    expect(ice.stage[5]).toBe(IceStage.White);
    expect(ice.stage[9]).toBe(IceStage.Hairline);
  });
});

function simBody(b: PondSnapshotBody): Body {
  return {
    id: b.id, seat: b.seat, kind: 'human', name: '', pos: { x: b.x, y: b.y }, vel: { x: b.vx, y: b.vy },
    stack: b.stack, gold: b.gold, alive: b.alive, tug: null, sledPos: { x: 0, y: 0 },
  };
}

describe('reconcile', () => {
  it('reconcile replays unacked inputs onto the server state', () => {
    const server = snap({ ackSeq: 2, bodies: [body({ x: 200, y: 150, vx: 30, vy: 0, stack: 2 }), body({ id: 7, role: 'rival' })] });
    const pending = [input(1, -1, 0), input(2, -1, 0), input(3, 1, 0), input(4, 0, 1), input(5, 0, 1)];
    const out = reconcile(server, 1, pending, skateStep);

    // The same body run through the shared step with only the unacked inputs.
    const ref = simBody(server.bodies[0]!);
    const state: PondState = { t: 0, ice: createIce(GRID_W, GRID_H), bodies: [ref], presents: [], events: [], scores: new Map() };
    for (const i of pending.slice(2)) step(state, new Map([[1, i]]), DT);

    expect(out).not.toBeNull();
    expect(out!.pos.x).toBeCloseTo(ref.pos.x, 6);
    expect(out!.pos.y).toBeCloseTo(ref.pos.y, 6);
    expect(out!.vel.x).toBeCloseTo(ref.vel.x, 6);
    expect(out!.vel.y).toBeCloseTo(ref.vel.y, 6);
    // Laden bodies turn slower: stack came from the server.
    expect(out!.stack).toBe(2);
  });

  it('returns the server state when everything is acked, and null without my body', () => {
    const server = snap({ ackSeq: 9, bodies: [body({ x: 42, y: 43 })] });
    expect(reconcile(server, 1, [input(8, 1, 1), input(9, 1, 1)], skateStep)?.pos).toEqual({ x: 42, y: 43 });
    expect(reconcile(server, 99, [], skateStep)).toBeNull();
  });
});

describe('Predictor', () => {
  const steer = { ax: 1, ay: 0, grab: false };
  const idle = { ax: 0, ay: 0, grab: false };

  function ticks(p: Predictor, raw: { ax: number; ay: number; grab: boolean }, n: number, t0: number): Input[] {
    const sent: Input[] = [];
    for (let i = 0; i < n; i++) {
      const out = p.tick(raw, t0 + (i * 1000) / SIM_HZ);
      if (out !== null) sent.push(out);
    }
    return sent;
  }

  it('sends every sim step while steering, and a 5 Hz heartbeat when idle and still', () => {
    const p = new Predictor();
    p.onSnapshot(snap(), 0);
    const steering = ticks(p, steer, SIM_HZ, 0);
    expect(steering).toHaveLength(SIM_HZ);
    expect(steering.map((i) => i.seq)).toEqual([...Array(SIM_HZ).keys()].map((k) => k + 1));

    // Coast to a stop, then a second of standing still.
    ticks(p, idle, SIM_HZ * 4, 1000);
    const still = ticks(p, idle, SIM_HZ, 5000);
    expect(still.length).toBe(5);
  });

  it('never predicts without my body or outside a loop', () => {
    const p = new Predictor();
    p.onSnapshot(snap({ phase: 'rewind' }), 0);
    ticks(p, steer, 5, 0);
    expect(p.position(200)).toBeNull();
    p.onSnapshot(snap({ bodies: [body({ alive: false })] }), 0);
    expect(p.position(200)).toBeNull();
  });

  it('moves my body ahead of the server at once from local input', () => {
    const p = new Predictor();
    p.onSnapshot(snap({ ackSeq: 0, bodies: [body({ x: 100, y: 100 })] }), 0);
    ticks(p, steer, 3, 0);
    expect(p.position(3 * (1000 / SIM_HZ))!.x).toBeGreaterThan(100);
  });

  it('smooths a small correction over about 100 ms and snaps a large one', () => {
    const p = new Predictor();
    p.onSnapshot(snap({ ackSeq: 0, bodies: [body({ x: 100, y: 100 })] }), 0);
    const sent = ticks(p, idle, 1, 0);
    const before = p.position(40)!;
    // The server says we are 10 px to the right of where we thought: shown position moves over time.
    p.onSnapshot(snap({ ackSeq: sent[0]!.seq, bodies: [body({ x: 110, y: 100 })] }), 40);
    expect(p.position(40)!.x).toBeCloseTo(before.x, 1);
    expect(p.position(90)!.x).toBeGreaterThan(before.x + 2);
    expect(p.position(90)!.x).toBeLessThan(110 - 2);
    expect(p.position(150)!.x).toBeCloseTo(110, 1);

    // A jump beyond SNAP_PX shows at once.
    p.onSnapshot(snap({ ackSeq: sent[0]!.seq, bodies: [body({ x: 110 + SNAP_PX + 30, y: 100 })] }), 200);
    expect(p.position(200)!.x).toBeCloseTo(110 + SNAP_PX + 30, 1);
  });

  it('starts numbering above a seq the server already acked (a reload that kept its seat)', () => {
    const p = new Predictor();
    p.onSnapshot(snap({ ackSeq: 5000 }), 0);
    const [first] = ticks(p, steer, 1, 0);
    expect(first!.seq).toBe(5001);
  });
});

describe('RttMeter', () => {
  it('measures send to ack and reports the low end of recent samples', () => {
    const m = new RttMeter();
    expect(m.value()).toBeNull();
    m.sent(1, 0);
    m.sent(2, 30);
    m.sent(3, 60);
    m.acked(1, 130); // 130
    m.acked(1, 150); // already counted
    m.acked(3, 150); // 90; seq 2 is skipped, not measured
    expect(m.value()).toBe(90);
  });
});

describe('persistentId', () => {
  it('keeps the stored id, stores a new one, and falls back to memory when storage throws', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    const a = persistentId(() => storage, 'k', () => 'abcdefgh1');
    expect(a.get()).toBe('abcdefgh1');
    expect(data.get('k')).toBe('abcdefgh1');
    expect(persistentId(() => storage, 'k', () => 'other').get()).toBe('abcdefgh1');

    const broken = persistentId(() => {
      throw new Error('SecurityError');
    }, 'k', () => 'memoryid1');
    expect(broken.get()).toBe('memoryid1');
    broken.set('memoryid2');
    expect(broken.get()).toBe('memoryid2');
  });
});

class FakeSocket {
  static all: FakeSocket[] = [];
  binaryType = 'blob';
  readyState = 0;
  sent: (string | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(d: string | Uint8Array): void {
    this.sent.push(d);
  }
  closedWith: number | null = null;
  close(code?: number): void {
    this.closedWith = code ?? 1005;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  hello(token = 'seat-token-1'): void {
    this.onmessage?.({ data: JSON.stringify({ t: 'hello', sessionId: 's', seatToken: token, pondId: 'p1', wake: null, moved: false }) });
  }
  drop(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

describe('connect', () => {
  let statuses: NetStatus[];
  let seat: string | null;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    statuses = [];
    seat = null;
  });
  afterEach(() => vi.useRealTimers());

  function open() {
    return connect(
      'ws://pond/ws',
      { onSnapshot: () => {}, onMessage: () => {}, onStatus: (s) => statuses.push(s) },
      {
        visitorId: 'visitor-123',
        tzOffsetMin: 420,
        seat: { get: () => seat, set: (v) => void (seat = v) },
        WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
        now: () => Date.now(),
      },
    );
  }
  const latest = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1]!;

  it('reconnect is immediate on 1012 and backs off otherwise', () => {
    open();
    expect(FakeSocket.all).toHaveLength(1);
    expect(latest().url).toBe('ws://pond/ws?v=visitor-123&tz=420&seat=');
    latest().open();
    latest().hello('seat-token-1');
    expect(seat).toBe('seat-token-1');

    latest().drop(1012);
    vi.advanceTimersByTime(0);
    expect(FakeSocket.all).toHaveLength(2);
    // The stored seat token goes back to the server.
    expect(latest().url).toContain('seat=seat-token-1');

    // No hello on the new instance yet: further failures back off 0.5, 1, 2, 4, 4 s.
    for (const wait of [500, 1000, 2000, 4000, 4000]) {
      const n = FakeSocket.all.length;
      latest().drop(1006);
      vi.advanceTimersByTime(wait - 1);
      expect(FakeSocket.all).toHaveLength(n);
      vi.advanceTimersByTime(1);
      expect(FakeSocket.all).toHaveLength(n + 1);
    }

    // A 1012 straight after a failed attempt is a server still going down: it backs off too.
    const n = FakeSocket.all.length;
    latest().drop(1012);
    vi.advanceTimersByTime(0);
    expect(FakeSocket.all).toHaveLength(n);
    vi.advanceTimersByTime(4000);
    expect(FakeSocket.all).toHaveLength(n + 1);

    // A hello resets the backoff.
    latest().open();
    latest().hello();
    latest().drop(1006);
    vi.advanceTimersByTime(500);
    expect(FakeSocket.all).toHaveLength(n + 2);
  });

  it('asks for a resync after a reconnect, not on the first connection', () => {
    open();
    latest().open();
    latest().hello();
    expect(latest().sent).toEqual([]);
    latest().drop(1012);
    vi.advanceTimersByTime(0);
    latest().open();
    latest().hello();
    expect(latest().sent).toEqual([JSON.stringify({ t: 'resync' })]);
  });

  it('does not reconnect when replaced by another tab (4000)', () => {
    open();
    latest().open();
    latest().hello();
    latest().drop(4000);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(statuses.at(-1)).toEqual({ kind: 'replaced' });
  });

  it('waits 10 s when the server is full (1013)', () => {
    open();
    latest().open();
    latest().onmessage?.({ data: JSON.stringify({ t: 'full' }) });
    latest().drop(1013);
    expect(statuses.at(-1)).toEqual({ kind: 'full', inMs: 10_000 });
    vi.advanceTimersByTime(9_999);
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('closes normally after 2 minutes hidden, stays closed, and reconnects with the seat when visible', () => {
    const link = open();
    latest().open();
    latest().hello('seat-token-1');
    link.setHidden(true);
    vi.advanceTimersByTime(119_999);
    expect(latest().closedWith).toBeNull();
    vi.advanceTimersByTime(1);
    expect(latest().closedWith).toBe(1000);
    expect(statuses.at(-1)).toEqual({ kind: 'paused' });
    // The close event that follows is ours: no reconnect, however long the tab stays hidden.
    latest().drop(1000);
    vi.advanceTimersByTime(60 * 60_000);
    expect(FakeSocket.all).toHaveLength(1);
    link.setHidden(false);
    expect(FakeSocket.all).toHaveLength(2);
    expect(latest().url).toContain('seat=seat-token-1');
  });

  it('a tab hidden for less than 2 minutes keeps its socket', () => {
    const link = open();
    latest().open();
    latest().hello();
    link.setHidden(true);
    vi.advanceTimersByTime(90_000);
    link.setHidden(false);
    vi.advanceTimersByTime(10 * 60_000);
    expect(latest().closedWith).toBeNull();
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('a hidden tab whose socket dropped stops retrying at 2 minutes and resumes when visible', () => {
    const link = open();
    latest().open();
    latest().hello();
    link.setHidden(true);
    vi.advanceTimersByTime(110_000);
    // Failures back off 0.5, 1, 2, 4 s: the last retry would land at 121.5 s, after the pause.
    for (const wait of [500, 1000, 2000, 4000]) {
      latest().drop(1006);
      vi.advanceTimersByTime(wait);
    }
    latest().drop(1006);
    const n = FakeSocket.all.length;
    vi.advanceTimersByTime(10_000);
    expect(statuses.at(-1)).toEqual({ kind: 'paused' });
    expect(FakeSocket.all).toHaveLength(n);
    link.setHidden(false);
    expect(FakeSocket.all).toHaveLength(n + 1);
    // A fresh start: the next failure waits 0.5 s, not 4.
    latest().drop(1006);
    vi.advanceTimersByTime(500);
    expect(FakeSocket.all).toHaveLength(n + 2);
  });

  it('reconnects at a set end once the socket is 25 minutes old, keeping the seat', () => {
    const got: string[] = [];
    connect(
      'ws://pond/ws',
      { onSnapshot: () => {}, onMessage: (m) => got.push(m.t), onStatus: (s) => statuses.push(s) },
      {
        visitorId: 'visitor-123',
        tzOffsetMin: 0,
        seat: { get: () => seat, set: (v) => void (seat = v) },
        WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
        now: () => Date.now(),
      },
    );
    const setEnd = JSON.stringify({ t: 'setEnd', result: { delivered: 1, bestSelf: 1, worstSelf: 1, selfDrowned: 0, selves: 3, recorded: false } });
    latest().open();
    latest().hello('seat-token-1');
    vi.advanceTimersByTime(24 * 60_000);
    latest().onmessage?.({ data: setEnd });
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    const old = latest();
    old.onmessage?.({ data: setEnd });
    expect(got.filter((t) => t === 'setEnd')).toHaveLength(2);
    expect(old.closedWith).toBe(1000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(latest().url).toContain('seat=seat-token-1');
    // The old socket's close event changes nothing.
    old.drop(1000);
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(2);
    // The new socket's clock starts over.
    latest().open();
    latest().hello('seat-token-1');
    vi.advanceTimersByTime(60_000);
    latest().onmessage?.({ data: setEnd });
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('decodes snapshots, sends inputs only while open, and close stops retrying', () => {
    const got: PondSnapshot[] = [];
    const link = connect(
      'ws://pond/ws',
      { onSnapshot: (s) => got.push(s), onMessage: () => {}, onStatus: () => {} },
      {
        visitorId: 'visitor-123',
        tzOffsetMin: 0,
        seat: { get: () => null, set: () => {} },
        WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
        now: () => 0,
      },
    );
    link.send(input(1, 1, 0));
    expect(latest().sent).toEqual([]);
    latest().open();
    link.send(input(2, 1, 0));
    expect(latest().sent).toHaveLength(1);
    expect((latest().sent[0] as Uint8Array)[0]).toBe(2);
    const bytes = encodeSnapshot(snap({ serverT: 3 }));
    latest().onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    // A malformed frame is dropped, not thrown.
    latest().onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
    expect(got).toHaveLength(1);
    expect(got[0]?.serverT).toBe(3);

    link.close();
    latest().drop(1000);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

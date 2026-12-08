import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hub } from '../src/server/hub';
import type { ConnectMeta, HubDeps, HubSocket } from '../src/server/hub';
import { Pond } from '../src/server/pond';
import { RecordingPool, memoryKV } from '../src/server/pool';
import type { KV } from '../src/server/pool';
import { writeLastActivity } from '../src/server/wake';
import { decodeRecording, decodeSnapshot, encodeInput } from '../src/shared/codec';
import type { PondSnapshot } from '../src/shared/codec';
import { LAYOUTS } from '../src/shared/layouts';
import { LOOP_SEC, LOOPS_PER_SET, REWIND_SEC, SEAT_HOLD_SEC, SIM_HZ } from '../src/shared/constants';
import type { RevealInfo, ServerMessage } from '../src/shared/protocol';

const START = 1_765_000_000_000;
const H = 3_600_000;
const M = 60_000;
const SET_SEC = LOOP_SEC * LOOPS_PER_SET + REWIND_SEC * (LOOPS_PER_SET - 1);

afterEach(() => {
  vi.restoreAllMocks();
});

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

class FakeSocket implements HubSocket {
  readonly sent: (string | Uint8Array)[] = [];
  closed: { code: number; reason?: string } | null = null;
  bufferedAmount = 0;
  private messageCb: ((d: string | Uint8Array) => void) | null = null;
  private closeCb: (() => void) | null = null;

  send(d: string | Uint8Array): void {
    if (this.closed !== null) throw new Error('socket is closed');
    this.sent.push(d);
  }

  close(code: number, reason?: string): void {
    if (this.closed !== null) return;
    this.closed = { code, reason };
    this.closeCb?.();
  }

  onMessage(cb: (d: string | Uint8Array) => void): void {
    this.messageCb = cb;
  }

  onClose(cb: () => void): void {
    this.closeCb = cb;
  }

  /** A message from the client. */
  deliver(d: string | Uint8Array): void {
    this.messageCb?.(d);
  }

  /** The client went away. */
  drop(): void {
    this.close(1006);
  }

  json(): ServerMessage[] {
    return this.sent.filter((d): d is string => typeof d === 'string').map((d) => JSON.parse(d) as ServerMessage);
  }

  first<T extends ServerMessage['t']>(t: T): Extract<ServerMessage, { t: T }> {
    const m = this.json().find((x) => x.t === t);
    if (m === undefined) throw new Error(`no ${t} message`);
    return m as Extract<ServerMessage, { t: T }>;
  }

  all<T extends ServerMessage['t']>(t: T): Extract<ServerMessage, { t: T }>[] {
    return this.json().filter((x) => x.t === t) as Extract<ServerMessage, { t: T }>[];
  }

  snapshots(): PondSnapshot[] {
    return this.sent.filter((d): d is Uint8Array => typeof d !== 'string').map((d) => decodeSnapshot(d));
  }
}

function rig(over: Partial<HubDeps> = {}) {
  const kv = over.kv ?? memoryKV();
  let nowMs = START;
  const rng = mulberry32(7);
  const pool = over.pool ?? new RecordingPool(kv, rng, () => nowMs);
  const clock = { starts: 0, stops: 0 };
  const hub = new Hub({
    pool,
    kv,
    now: () => nowMs,
    rng,
    startedAtMs: START - 10 * M,
    log: () => {},
    startClock: () => {
      clock.starts++;
      return () => {
        clock.stops++;
      };
    },
    ...over,
  });
  let visitors = 0;
  return {
    hub,
    kv,
    pool,
    clock,
    advance(ms: number): void {
      nowMs += ms;
    },
    ticks(n: number): void {
      for (let i = 0; i < n; i++) {
        nowMs += 1000 / SIM_HZ;
        hub.tick(1 / SIM_HZ);
      }
    },
    seconds(s: number): void {
      this.ticks(Math.round(s * SIM_HZ));
    },
    /** 2 s of skating back and forth, so the run shows play and can be kept for the pool. */
    skate(ws: FakeSocket): void {
      for (let i = 0; i < 4; i++) {
        ws.deliver(encodeInput({ seq: 1000 + i, ax: i % 2 === 0 ? 1 : -1, ay: 0, grab: false }));
        this.seconds(0.5);
      }
      ws.deliver(encodeInput({ seq: 1004, ax: 0, ay: 0, grab: false }));
    },
    async join(meta: Partial<ConnectMeta> = {}): Promise<FakeSocket> {
      const ws = new FakeSocket();
      visitors++;
      await hub.connect(ws, { visitorId: `visitor-${visitors}abc`, tzOffsetMin: 420, country: null, seatToken: null, ...meta });
      return ws;
    },
  };
}

const you = (ws: FakeSocket) => ws.all('roster').at(-1)?.seats.find((s) => s.role === 'you');

describe('Hub', () => {
  it('a socket is placed in a pond and receives snapshots at SNAPSHOT_HZ', async () => {
    const r = rig();
    const ws = await r.join();
    const hello = ws.first('hello');
    expect(hello.pondId).toMatch(/\S/);
    expect(hello.seatToken).toMatch(/\S/);
    expect(hello.sessionId).toMatch(/\S/);
    expect(hello.moved).toBe(false);
    // Up 10 minutes and not woken by this socket.
    expect(hello.wake).toBe('The pond has been awake 10 min.');
    expect(LAYOUTS.some((l) => l.id === hello.layoutId)).toBe(true);
    const roster = ws.all('roster').at(-1);
    expect(roster?.layoutId).toBe(hello.layoutId);
    expect(roster?.score).toBe(0);
    expect(you(ws)).toBeDefined();
    expect(r.clock.starts).toBe(1);

    r.ticks(SIM_HZ);
    const snaps = ws.snapshots();
    expect(snaps).toHaveLength(20);
    expect(snaps.at(-1)?.bodies.some((b) => b.role === 'you')).toBe(true);
    expect(snaps.at(-1)?.loopIndex).toBe(0);
  });

  it('inputs beyond 40/s are ignored', async () => {
    const r = rig();
    const ws = await r.join();
    for (let seq = 1; seq <= 100; seq++) ws.deliver(encodeInput({ seq, ax: 1, ay: 0, grab: false }));
    r.ticks(2);
    expect(ws.snapshots().at(-1)?.ackSeq).toBe(40);
    r.advance(1000);
    ws.deliver(encodeInput({ seq: 101, ax: 1, ay: 0, grab: false }));
    r.ticks(2);
    expect(ws.snapshots().at(-1)?.ackSeq).toBe(101);
  });

  it('malformed JSON and unknown binary are ignored', async () => {
    const r = rig();
    const ws = await r.join();
    expect(() => {
      ws.deliver('{');
      ws.deliver('{"t":"nope"}');
      ws.deliver('{"t":"mimeSeen","bodyId":"x"}');
      ws.deliver('null');
      ws.deliver(new Uint8Array([9, 9, 9]));
    }).not.toThrow();
    r.ticks(3);
    expect(ws.snapshots().length).toBeGreaterThan(0);
    expect(ws.closed).toBeNull();
  });

  it('reconnecting with a seat token within SEAT_HOLD_SEC gets the same seat', async () => {
    const r = rig();
    const a = await r.join({ visitorId: 'visitor-aaaa' });
    const hello = a.first('hello');
    r.seconds(1);
    const seat = you(a)?.seat;
    a.drop();
    r.seconds(SEAT_HOLD_SEC - 5);

    const back = await r.join({ visitorId: 'visitor-aaaa', seatToken: hello.seatToken });
    const again = back.first('hello');
    expect(again.sessionId).toBe(hello.sessionId);
    expect(again.pondId).toBe(hello.pondId);
    expect(again.moved).toBe(false);
    expect(you(back)?.seat).toBe(seat);

    // Past the hold the seat is gone: a fresh session, and the client is told the pond moved.
    back.drop();
    r.seconds(SEAT_HOLD_SEC + 2);
    const late = await r.join({ visitorId: 'visitor-aaaa', seatToken: again.seatToken });
    expect(late.first('hello').moved).toBe(true);
    expect(late.first('hello').sessionId).not.toBe(hello.sessionId);
  });

  it('a second socket with the same seat token replaces the first', async () => {
    const r = rig();
    const a = await r.join({ visitorId: 'visitor-aaaa' });
    const token = a.first('hello').seatToken;
    const b = await r.join({ visitorId: 'visitor-aaaa', seatToken: token });
    expect(a.closed?.code).toBe(4000);
    expect(b.first('hello').moved).toBe(false);
    r.ticks(3);
    expect(b.snapshots().at(-1)?.bodies.some((x) => x.role === 'you')).toBe(true);
  });

  it('a newcomer to a running pond is told when it drops in', async () => {
    const r = rig();
    const a = await r.join();
    r.seconds(10);
    const b = await r.join();
    expect(b.first('hello').pondId).toBe(a.first('hello').pondId);
    const joining = b.first('joining');
    expect(joining.inSec).toBeCloseTo(LOOP_SEC - 10 + REWIND_SEC, 0);
  });

  it('refuses sockets beyond the instance cap with full and 1013', async () => {
    const r = rig({ maxSockets: 1 });
    await r.join();
    const extra = await r.join();
    expect(extra.json()).toEqual([{ t: 'full' }]);
    expect(extra.closed?.code).toBe(1013);
  });

  it('shutdown closes every socket with 1012', async () => {
    const r = rig();
    const a = await r.join();
    const b = await r.join();
    r.ticks(3);
    await r.hub.shutdown();
    expect(a.closed?.code).toBe(1012);
    expect(b.closed?.code).toBe(1012);
    expect(r.clock.stops).toBe(1);
  });

  it('shutdown saves the recording of a set in progress, once', async () => {
    const r = rig();
    const save = vi.spyOn(r.pool, 'recordOutcomes');
    const ws = await r.join();
    r.skate(ws);
    r.seconds(LOOP_SEC + REWIND_SEC + 1);
    await r.hub.shutdown();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0].recordings).toHaveLength(1);
    expect(ws.all('setEnd')).toHaveLength(0);
    expect(await r.kv.list('rec/')).toHaveLength(1);
    r.ticks(5);
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe('restarts and failures', () => {
  it('shutdown writes lastActivity before any socket is closed', async () => {
    const order: string[] = [];
    const inner = memoryKV();
    const kv: KV = {
      get: (k) => inner.get(k),
      list: (p) => inner.list(p),
      set: async (k, d, o) => {
        const ok = await inner.set(k, d, o);
        if (k === 'meta/lastActivity') order.push('write');
        return ok;
      },
    };
    const r = rig({ kv });
    const a = await r.join();
    const b = await r.join();
    for (const ws of [a, b]) {
      const close = ws.close.bind(ws);
      ws.close = (code: number, reason?: string) => {
        order.push(`close ${code}`);
        close(code, reason);
      };
    }
    r.ticks(3);
    // stop() (what onShutdown awaits before closing stray sockets) resolves only once both are done.
    await r.hub.stop();
    expect(order).toEqual(['write', 'close 1012', 'close 1012']);
    await r.hub.shutdown();
    expect(order).toEqual(['write', 'close 1012', 'close 1012']);
  });

  it('a seat-token reconnect within 30 s of start gets no woke line', async () => {
    const kv = memoryKV();
    const startedAtMs = START - 2_000;
    await writeLastActivity(kv, startedAtMs - 3 * H);
    const r = rig({ kv, startedAtMs });
    // The token is from the instance that just restarted: this player was playing, nothing slept.
    const back = await r.join({ seatToken: 'a-token-from-the-old-instance' });
    expect(back.first('hello').moved).toBe(true);
    expect(back.first('hello').wake).toBeNull();
    // And a fresh socket after it is not the first human either.
    const fresh = await r.join();
    expect(fresh.first('hello').wake).toBeNull();
  });

  it('lastActivity is written every minute while sockets are open', async () => {
    const r = rig();
    await r.join();
    const read = async () => {
      await r.hub.settled();
      const hit = await r.kv.get('meta/lastActivity');
      return hit === null ? null : Number(new TextDecoder().decode(hit.data));
    };
    r.seconds(2);
    const firstBeat = await read();
    expect(firstBeat).not.toBeNull();
    r.seconds(61);
    expect(await read()).toBeGreaterThanOrEqual((firstBeat as number) + 60_000);
  });

  it('the roster is resent at each loop start even when unchanged', async () => {
    vi.spyOn(Pond.prototype, 'rosterFor').mockReturnValue([{ seat: 0, bodyId: 1, name: 'Hal', role: 'you' }]);
    const r = rig();
    const ws = await r.join();
    r.seconds(5);
    expect(ws.all('roster')).toHaveLength(1);
    r.seconds(LOOP_SEC + REWIND_SEC - 5 + 0.5);
    expect(ws.all('roster')).toHaveLength(2);
    // It arrives before the first snapshot of the new loop.
    const idx = ws.sent.findIndex((d) => typeof d !== 'string' && decodeSnapshot(d).loopIndex === 1 && decodeSnapshot(d).phase === 'loop');
    const before = ws.sent[idx - 1];
    expect(typeof before === 'string' && JSON.parse(before).t).toBe('roster');
    r.seconds(LOOP_SEC + REWIND_SEC);
    expect(ws.all('roster')).toHaveLength(3);
  });

  it('a roster goes out again when the viewer score changes, carrying the new score', async () => {
    let score = 0;
    vi.spyOn(Pond.prototype, 'rosterFor').mockReturnValue([{ seat: 0, bodyId: 1, name: 'Hal', role: 'you' }]);
    vi.spyOn(Pond.prototype, 'scoreFor').mockImplementation(() => score);
    const r = rig();
    const ws = await r.join();
    r.seconds(2);
    expect(ws.all('roster')).toHaveLength(1);
    score = 5;
    r.seconds(0.2);
    expect(ws.all('roster').map((m) => m.score)).toEqual([0, 5]);
  });

  it('a pond that throws still reports its set, then its sockets reconnect elsewhere', async () => {
    const r = rig();
    const save = vi.spyOn(r.pool, 'recordOutcomes');
    const ws = await r.join();
    r.skate(ws);
    r.seconds(LOOP_SEC + REWIND_SEC - 1);
    vi.spyOn(Pond.prototype, 'tick').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    r.ticks(1);
    expect(ws.closed?.code).toBe(1011);
    expect(ws.all('setEnd')).toHaveLength(0);
    expect(r.hub.stats().ponds).toBe(0);
    r.seconds(16);
    await r.hub.settled();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0].recordings).toHaveLength(1);
  });
});

describe('cold start: the recording pool', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** One recording from every seat of every layout, by people who are not the joiner. */
  async function seeded(): Promise<KV> {
    const kv = memoryKV();
    const writer = new RecordingPool(kv, () => 0.5, () => START);
    let n = 0;
    for (const l of LAYOUTS) {
      for (const s of l.spawns) {
        n++;
        await writer.save({
          id: `${(1_000_000 + n).toString(36)}-s`, layoutId: l.id, visitorId: `seeder-${n}-xyz`, createdAt: START - H, tzOffsetMin: 0, country: null,
          initials: null, frames: new Int16Array([s.x * 4, s.y * 4, s.x * 4, s.y * 4]), events: [],
        });
      }
    }
    return kv;
  }

  /** list() answers after ms (forever when ms is null) while `slow` is on. */
  function slowList(kv: KV, ms: number | null, slow = { on: true }): KV {
    return {
      ...kv,
      list: (p) => (!slow.on ? kv.list(p) : new Promise((res, rej) => (ms === null ? undefined : setTimeout(() => kv.list(p).then(res, rej), ms)))),
    };
  }

  const revealOf = (ws: FakeSocket): RevealInfo[] => ws.first('reveal').info;

  it('the page request starts warming the pool before any socket', async () => {
    const kv = memoryKV();
    const lists: string[] = [];
    const r = rig({ kv: { ...kv, list: (p) => (lists.push(p), kv.list(p)) } });
    await r.hub.pageWake(false);
    expect(lists.sort()).toEqual(LAYOUTS.map((l) => `rec/${l.id}/`).sort());
    lists.length = 0;
    r.hub.prewarm();
    expect(lists).toEqual([]); // already loaded: nothing to read again
  });

  it('the first human of a cold instance is seated with strangers when the pool loads within 3 s', async () => {
    vi.useFakeTimers();
    const r = rig({ kv: slowList(await seeded(), 2_500) });
    let placed = false;
    const joining = r.join().then((ws) => ((placed = true), ws));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(placed).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    const ws = await joining;
    r.seconds(LOOP_SEC + REWIND_SEC + 30.5);
    const kinds = revealOf(ws).map((i) => i.kind);
    expect(kinds).toHaveLength(5);
    expect(kinds.every((k) => k === 'recording')).toBe(true);
  });

  it('a pool that never answers holds the first human 3 s at most, then seats plain bots', async () => {
    vi.useFakeTimers();
    const r = rig({ kv: slowList(await seeded(), null) });
    let placed = false;
    const joining = r.join().then((ws) => ((placed = true), ws));
    await vi.advanceTimersByTimeAsync(2_900);
    expect(placed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    const ws = await joining;
    r.seconds(LOOP_SEC + REWIND_SEC + 30.5);
    const info = revealOf(ws);
    expect(info).toHaveLength(5);
    // Recordings may exist: it is not known that the pool is empty, so no seat claims it is.
    expect(info.every((i) => i.kind === 'bot' && !i.poolEmpty)).toBe(true);
  });

  it('once the pool has loaded, a slow refresh holds a socket 800 ms at most', async () => {
    vi.useFakeTimers();
    const slow = { on: false };
    const r = rig({ kv: slowList(await seeded(), null, slow) });
    r.hub.prewarm();
    await vi.advanceTimersByTimeAsync(0);
    slow.on = true;
    r.advance(11 * M); // the cache is due for a refresh
    let placed = false;
    const joining = r.join().then((ws) => ((placed = true), ws));
    await vi.advanceTimersByTimeAsync(700);
    expect(placed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(placed).toBe(true);
    const ws = await joining;
    r.seconds(LOOP_SEC + REWIND_SEC + 30.5);
    expect(revealOf(ws).every((i) => i.kind === 'recording')).toBe(true);
  });

  it('an empty pool that loaded says so on every bot seat', async () => {
    const r = rig();
    const ws = await r.join();
    r.seconds(LOOP_SEC + REWIND_SEC + 30.5);
    const info = revealOf(ws);
    expect(info).toHaveLength(5);
    expect(info.every((i) => i.kind === 'bot' && i.poolEmpty)).toBe(true);
  });
});

describe('wake line', () => {
  it('the page asks first: the title gets the woke line and the socket after it does not repeat it', async () => {
    const kv = memoryKV();
    const startedAtMs = START - 2_000;
    await writeLastActivity(kv, startedAtMs - (3 * H + 12 * M));
    const r = rig({ kv, startedAtMs });
    expect(await r.hub.pageWake(false)).toBe('The pond was asleep for 3 h 12 min. You woke it.');
    const ws = await r.join();
    expect(ws.first('hello').wake).toBeNull();
    // A second page in the first minute has nothing true to add.
    expect(await r.hub.pageWake(false)).toBeNull();
  });

  it('a cold page waits up to 2 s for lastActivity, not 800 ms', async () => {
    vi.useFakeTimers();
    try {
      const kv = memoryKV();
      const startedAtMs = START - 2_000;
      await writeLastActivity(kv, startedAtMs - 3 * H);
      const slowGet: KV = { ...kv, get: (k) => new Promise((res, rej) => setTimeout(() => kv.get(k).then(res, rej), 1_500)) };
      const r = rig({ kv: slowGet, startedAtMs });
      const line = r.hub.pageWake(false);
      await vi.advanceTimersByTimeAsync(1_600);
      expect(await line).toBe('The pond was asleep for 3 h 0 min. You woke it.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a page reloaded with a seat woke nothing', async () => {
    const kv = memoryKV();
    const startedAtMs = START - 2_000;
    await writeLastActivity(kv, startedAtMs - 3 * H);
    const r = rig({ kv, startedAtMs });
    expect(await r.hub.pageWake(true)).toBeNull();
  });

  it('the first socket after a cold start reads lastActivity and is told it woke the pond; later sockets are not', async () => {
    const kv = memoryKV();
    const startedAtMs = START - 2_000;
    await writeLastActivity(kv, startedAtMs - (3 * H + 12 * M));
    const r = rig({ kv, startedAtMs });
    const first = await r.join();
    expect(first.first('hello').wake).toBe('The pond was asleep for 3 h 12 min. You woke it.');
    const second = await r.join();
    expect(second.first('hello').wake).toBeNull();
    r.advance(5 * M);
    const later = await r.join();
    expect(later.first('hello').wake).toMatch(/^The pond has been awake 5 min\.$/);
  });

  it('lastActivity is written when the last socket closes', async () => {
    const r = rig();
    const a = await r.join();
    const b = await r.join();
    a.drop();
    await r.hub.settled();
    expect(await r.kv.get('meta/lastActivity')).toBeNull();
    r.advance(1234);
    b.drop();
    await r.hub.settled();
    const hit = await r.kv.get('meta/lastActivity');
    expect(Number(new TextDecoder().decode(hit?.data))).toBe(START + 1234);
  });
});

describe('set end', () => {
  /** Plays one whole set with the socket connected, then waits out the initials window. */
  async function playSet(r: ReturnType<typeof rig>, ws: FakeSocket, extra = 20): Promise<void> {
    r.seconds(SET_SEC + 0.5);
    expect(ws.all('setEnd')).toHaveLength(1);
    r.seconds(extra);
    await r.hub.settled();
  }

  async function savedInitials(r: ReturnType<typeof rig>): Promise<(string | null)[]> {
    const keys = await r.kv.list('rec/');
    const out: (string | null)[] = [];
    for (const k of keys) {
      const hit = await r.kv.get(k);
      if (hit !== null) out.push(decodeRecording(hit.data).initials);
    }
    return out;
  }

  it('saves the recording once, sends the result and marks the afterlife seen', async () => {
    const r = rig();
    const save = vi.spyOn(r.pool, 'recordOutcomes');
    const seen = vi.spyOn(r.pool, 'markSeen');
    const ws = await r.join({ visitorId: 'visitor-solo' });
    r.skate(ws);
    await playSet(r, ws);
    expect(save).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith('visitor-solo');
    const result = ws.first('setEnd').result;
    expect(result.selves).toBe(3);
    expect(result.recorded).toBe(true);
    expect(await savedInitials(r)).toEqual([null]);
  });

  it('a player who never moved is not told their run is a recording, and nothing is saved', async () => {
    const r = rig();
    const ws = await r.join();
    await playSet(r, ws);
    expect(ws.first('setEnd').result.recorded).toBe(false);
    expect(await r.kv.list('rec/')).toEqual([]);
  });

  it('attaches valid initials to the recording', async () => {
    const r = rig();
    const ws = await r.join();
    r.skate(ws);
    r.seconds(SET_SEC + 1);
    ws.deliver(JSON.stringify({ t: 'initials', value: 'abc' }));
    await playSet(r, ws, 19);
    expect(await savedInitials(r)).toEqual(['ABC']);
  });

  it('oversized messages are dropped', async () => {
    const r = rig();
    const ws = await r.join();
    r.skate(ws);
    r.seconds(SET_SEC + 1);
    ws.deliver(JSON.stringify({ t: 'initials', value: 'abc', pad: 'x'.repeat(300) }));
    await playSet(r, ws, 19);
    expect(await savedInitials(r)).toEqual([null]);
  });

  it('an empty pond keeps ticking until its set ends, then is dropped and the loop stops', async () => {
    const r = rig();
    const save = vi.spyOn(r.pool, 'recordOutcomes');
    const ws = await r.join();
    r.skate(ws);
    r.seconds(LOOP_SEC - 1);
    ws.drop();
    r.seconds(LOOP_SEC);
    expect(r.hub.stats().ponds).toBe(1);
    r.seconds(SET_SEC);
    await r.hub.settled();
    expect(save).toHaveBeenCalledTimes(1);
    // The loop-1 run was played connected throughout, so it is saved although its player left.
    expect(save.mock.calls[0]?.[0].recordings).toHaveLength(1);
    expect(r.hub.stats()).toMatchObject({ ponds: 0, sockets: 0, sessions: 0, pendingResults: 0 });
    expect(r.clock.stops).toBe(1);
  });
});

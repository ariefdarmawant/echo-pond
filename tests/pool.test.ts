import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERSONAS } from '../src/server/bot';
import type { SetResult } from '../src/server/pond';
import { RecordingPool, formatLocalTime, memoryKV, storeName, validInitials } from '../src/server/pool';
import type { KV } from '../src/server/pool';
import type { Recording } from '../src/shared/types';
import { LAYOUTS } from '../src/shared/layouts';
import type { Layout } from '../src/shared/layouts';
import { originSeat } from '../src/server/seats';

afterEach(() => {
  vi.restoreAllMocks();
});

function rec(over: Partial<Recording> = {}): Recording {
  return {
    id: 'a',
    layoutId: 'L1',
    visitorId: 'v1',
    createdAt: 1000,
    tzOffsetMin: 0,
    country: null,
    initials: null,
    frames: new Int16Array([1, 2, 3, 4]),
    events: [{ t: 1, kind: 'scoop', presentId: 3 }],
    ...over,
  };
}

/** Ids sort by age the way the real recordingId() does: base-36 ms first. */
function recAt(n: number, over: Partial<Recording> = {}): Recording {
  return rec({ id: `${(1_000_000 + n).toString(36)}-x`, visitorId: `v${n}`, createdAt: n, ...over });
}

const seq = (...vals: number[]) => {
  let i = 0;
  return () => vals[i++ % vals.length] as number;
};

function makePool(kv: KV = memoryKV(), rng: () => number = () => 0.5) {
  return { kv, pool: new RecordingPool(kv, rng, () => 5_000) };
}

function outcome(recordingId: string, over: Partial<SetResult['strangerOutcomes'][number]> = {}): SetResult['strangerOutcomes'][number] {
  return { recordingId, stolenFrom: 0, drowned: 0, tookGold: false, goldFrom: null, ...over };
}

function result(over: Partial<SetResult> = {}): SetResult {
  return { layoutId: 'L1', recordings: [], perHuman: [], strangerOutcomes: [], ...over };
}

function throwingKV(): KV {
  const boom = () => Promise.reject(new Error('blobs down'));
  return { get: boom, set: boom, list: boom };
}

describe('storeName', () => {
  it('is per deploy context', () => {
    expect(storeName('production')).toBe('echo-pond-production');
    expect(storeName('deploy-preview')).toBe('echo-pond-deploy-preview');
  });
});

describe('memoryKV', () => {
  const bytes = (...b: number[]) => new Uint8Array(b);

  it('emulates etag, onlyIfNew and onlyIfMatch', async () => {
    const kv = memoryKV();
    expect(await kv.get('k')).toBeNull();
    expect(await kv.set('k', bytes(1), { onlyIfNew: true })).toBe(true);
    expect(await kv.set('k', bytes(2), { onlyIfNew: true })).toBe(false);
    const first = await kv.get('k');
    expect(Array.from(first!.data)).toEqual([1]);
    expect(await kv.set('k', bytes(3), { onlyIfMatch: 'stale' })).toBe(false);
    expect(await kv.set('k', bytes(3), { onlyIfMatch: first!.etag })).toBe(true);
    const second = await kv.get('k');
    expect(Array.from(second!.data)).toEqual([3]);
    expect(second!.etag).not.toBe(first!.etag);
    expect(await kv.set('k', bytes(4), { onlyIfMatch: first!.etag })).toBe(false);
  });

  it('refuses onlyIfMatch on a missing key and an unconditional set overwrites', async () => {
    const kv = memoryKV();
    expect(await kv.set('missing', bytes(1), { onlyIfMatch: '1' })).toBe(false);
    expect(await kv.set('k', bytes(1))).toBe(true);
    expect(await kv.set('k', bytes(2))).toBe(true);
  });

  it('rejects onlyIfNew together with onlyIfMatch, like the real client', async () => {
    await expect(memoryKV().set('k', bytes(1), { onlyIfNew: true, onlyIfMatch: '1' })).rejects.toThrow();
  });

  it('hands out copies, and lists by prefix in key order', async () => {
    const kv = memoryKV();
    await kv.set('rec/L1/b', bytes(1, 2));
    await kv.set('rec/L1/a', bytes(1, 2));
    await kv.set('rec/L2/c', bytes(1, 2));
    (await kv.get('rec/L1/a'))!.data[0] = 9;
    expect(Array.from((await kv.get('rec/L1/a'))!.data)).toEqual([1, 2]);
    expect(await kv.list('rec/L1/')).toEqual(['rec/L1/a', 'rec/L1/b']);
  });
});

describe('RecordingPool strangers', () => {
  it('saved recordings come back from pickStrangers for that layout only', async () => {
    const { pool } = makePool();
    await pool.save(recAt(1));
    await pool.save(recAt(2, { layoutId: 'L2' }));
    expect(pool.pickStrangers('L1', 5, []).map((r) => r.visitorId)).toEqual(['v1']);
    expect(pool.pickStrangers('L2', 5, []).map((r) => r.visitorId)).toEqual(['v2']);
    expect(pool.pickStrangers('L3', 5, [])).toEqual([]);
  });

  it('round-trips recordings through the KV: a fresh pool warms what another saved', async () => {
    const kv = memoryKV();
    await new RecordingPool(kv, () => 0.5, () => 0).save(recAt(1));
    const { pool } = makePool(kv);
    expect(pool.pickStrangers('L1', 5, [])).toEqual([]);
    await pool.warm('L1');
    const [got] = pool.pickStrangers('L1', 5, []);
    expect(got).toEqual(recAt(1));
  });

  it('save is idempotent: a second save of the same id does not overwrite', async () => {
    const { kv, pool } = makePool();
    await pool.save(recAt(1, { initials: 'ABC' }));
    await pool.save(recAt(1, { initials: 'XYZ' }));
    const fresh = makePool(kv).pool;
    await fresh.warm('L1');
    expect(fresh.pickStrangers('L1', 5, [])[0]?.initials).toBe('ABC');
  });

  it('pickStrangers excludes the current visitors and prefers recent recordings', async () => {
    const { pool } = makePool(memoryKV(), seq(0.1, 0.9, 0.4, 0.6, 0.2, 0.8));
    for (let n = 1; n <= 60; n++) await pool.save(recAt(n));
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      for (const r of pool.pickStrangers('L1', 3, ['v60', 'v59'])) {
        expect(['v60', 'v59']).not.toContain(r.visitorId);
        expect(Number(r.visitorId.slice(1))).toBeGreaterThan(38);
        seen.add(r.visitorId);
      }
    }
    expect(seen.size).toBeGreaterThan(3);
  });

  it('pickStrangers keeps only runs from free origin seats, one per seat', async () => {
    const layout = LAYOUTS[0] as Layout;
    const from = (seat: number): Int16Array => {
      const s = layout.spawns[seat] as { x: number; y: number };
      return new Int16Array([s.x * 4, s.y * 4, s.x * 4, s.y * 4]);
    };
    const { pool } = makePool(memoryKV(), Math.random);
    const seats = [0, 0, 2, 2, 2, 4, 6];
    for (const [i, seat] of seats.entries()) await pool.save(recAt(i + 1, { layoutId: layout.id, frames: from(seat) }));
    for (let k = 0; k < 20; k++) {
      const got = pool.pickStrangers(layout.id, 5, [], [1, 2, 3, 4]);
      const origins = got.map((r) => originSeat(r, layout));
      expect(origins.sort()).toEqual([2, 4]);
    }
  });

  it('picks differ between calls and never repeat within one pick', async () => {
    const { pool } = makePool(memoryKV(), Math.random);
    for (let n = 1; n <= 12; n++) await pool.save(recAt(n));
    const picks = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const ids = pool.pickStrangers('L1', 4, []).map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(4);
      picks.add(ids.join());
    }
    expect(picks.size).toBeGreaterThan(1);
  });

  it('warm reads only the 40 newest recordings of a layout', async () => {
    const kv = memoryKV();
    const writer = makePool(kv).pool;
    for (let n = 1; n <= 55; n++) await writer.save(recAt(n));
    const read: string[] = [];
    const spy: KV = { ...kv, get: (k) => (read.push(k), kv.get(k)) };
    await makePool(spy).pool.warm('L1');
    expect(read).toHaveLength(40);
    const oldest = (1_000_000 + 16).toString(36);
    expect(read.some((k) => k.includes(`/${oldest}-`))).toBe(true);
    expect(read.some((k) => k.includes(`/${(1_000_000 + 15).toString(36)}-`))).toBe(false);
  });

  it('warm orders by the time prefix, not by suffix length', async () => {
    const kv = memoryKV();
    const writer = makePool(kv).pool;
    const time = (n: number) => (1_000_000 + n).toString(36);
    for (let n = 1; n <= 40; n++) await writer.save(rec({ id: `${time(n)}-abcdef`, visitorId: `f${n}`, createdAt: n }));
    await writer.save(rec({ id: `${time(50)}-a`, visitorId: 'newest', createdAt: 50 }));
    await writer.save(rec({ id: `${time(0)}-abcdef`, visitorId: 'oldest', createdAt: 0 }));
    const read: string[] = [];
    const spy: KV = { ...kv, get: (k) => (read.push(k), kv.get(k)) };
    await makePool(spy).pool.warm('L1');
    expect(read).toHaveLength(40);
    expect(read).toContain(`rec/L1/${time(50)}-a`);
    expect(read).not.toContain(`rec/L1/${time(0)}-abcdef`);
    expect(read).not.toContain(`rec/L1/${time(1)}-abcdef`);
  });

  it('warm refreshes only after 10 minutes', async () => {
    const kv = memoryKV();
    let t = 0;
    const pool = new RecordingPool(kv, () => 0.5, () => t);
    await pool.warm('L1');
    await new RecordingPool(kv, () => 0.5, () => t).save(recAt(1));
    t += 9 * 60_000;
    await pool.warm('L1');
    expect(pool.pickStrangers('L1', 5, [])).toEqual([]);
    t += 2 * 60_000;
    await pool.warm('L1');
    expect(pool.pickStrangers('L1', 5, [])).toHaveLength(1);
  });

  it('pickStrangers returns [] when the KV throws, and logs once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool } = makePool(throwingKV());
    await pool.warm('L1');
    expect(pool.pickStrangers('L1', 3, [])).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]?.[0] as string).evt).toBe('pool.warm.failed');
  });

  it('pickStrangers never throws, even if the rng does', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool } = makePool(memoryKV(), () => {
      throw new Error('rng');
    });
    await pool.save(recAt(1));
    await pool.save(recAt(2));
    expect(pool.pickStrangers('L1', 3, [])).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('skips undecodable blobs and keeps the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = memoryKV();
    await makePool(kv).pool.save(recAt(1));
    await kv.set('rec/L1/zzzzzzzz-junk', new Uint8Array([1, 2, 3]));
    const { pool } = makePool(kv);
    await pool.warm('L1');
    expect(pool.pickStrangers('L1', 5, []).map((r) => r.visitorId)).toEqual(['v1']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a failed warm backs off instead of hammering the KV', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const kv: KV = { ...memoryKV(), list: () => (calls++, Promise.reject(new Error('down'))) };
    const pool = new RecordingPool(kv, () => 0.5, () => 0);
    await pool.warm('L1');
    await pool.warm('L1');
    expect(calls).toBe(1);
  });

  it('concurrent warms share one load', async () => {
    const kv = memoryKV();
    let lists = 0;
    const counting: KV = { ...kv, list: (p) => (lists++, kv.list(p)) };
    const pool = new RecordingPool(counting, () => 0.5, () => 0);
    await Promise.all([pool.warm('L1'), pool.warm('L1'), pool.warm('L1')]);
    expect(lists).toBe(1);
  });
});

describe('RecordingPool load state', () => {
  it('knows a layout is empty only after a load that succeeded and found nothing', async () => {
    const { pool } = makePool();
    expect(pool.loadedOnce('L1')).toBe(false);
    expect(pool.knownEmpty('L1')).toBe(false);
    await pool.warm('L1');
    expect(pool.loadedOnce('L1')).toBe(true);
    expect(pool.knownEmpty('L1')).toBe(true);
  });

  it('a layout with recordings is not empty, even when every one is the viewer own', async () => {
    const kv = memoryKV();
    await makePool(kv).pool.save(recAt(1));
    const { pool } = makePool(kv);
    await pool.warm('L1');
    expect(pool.pickStrangers('L1', 3, ['v1'])).toEqual([]);
    expect(pool.knownEmpty('L1')).toBe(false);
  });

  it('a failed load leaves the layout unknown, not empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool } = makePool(throwingKV());
    await pool.warm('L1');
    expect(pool.loadedOnce('L1')).toBe(false);
    expect(pool.knownEmpty('L1')).toBe(false);
  });

  it('a save before any load does not count as a load', async () => {
    const { pool } = makePool();
    await pool.save(recAt(1));
    expect(pool.loadedOnce('L1')).toBe(false);
    expect(pool.knownEmpty('L1')).toBe(false);
  });
});

describe('RecordingPool gold', () => {
  const layout = LAYOUTS[0] as Layout;
  const gold = layout.drops.findIndex((d) => d.value === 5) + 1;
  const from = (seat: number): Int16Array => {
    const s = layout.spawns[seat] as { x: number; y: number };
    return new Int16Array([s.x * 4, s.y * 4, s.x * 4, s.y * 4]);
  };
  const plain = (n: number, seat: number) =>
    recAt(n, { layoutId: layout.id, frames: from(seat), events: [{ t: 1, kind: 'scoop', presentId: gold === 1 ? 2 : 1 }] });
  const chaser = (n: number, seat: number) =>
    recAt(n, { layoutId: layout.id, frames: from(seat), events: [{ t: 20, kind: 'scoop', presentId: gold }] });

  it('always seats one run that scoops the gold when an eligible one exists', async () => {
    expect(gold).toBeGreaterThan(0);
    const { pool } = makePool(memoryKV(), Math.random);
    // Twelve plain runs from seats 1..6, and one gold-chaser from seat 3, older than all of them (outside the newest window too).
    await pool.save(chaser(1, 3));
    for (let n = 2; n <= 30; n++) await pool.save(plain(n, 1 + (n % 6)));
    for (let k = 0; k < 40; k++) {
      const got = pool.pickStrangers(layout.id, 5, [], [1, 2, 3, 4, 5, 6]);
      expect(got.some((r) => r.events.some((e) => e.kind === 'scoop' && e.presentId === gold))).toBe(true);
      const origins = got.map((r) => originSeat(r, layout));
      expect(new Set(origins).size).toBe(origins.length);
    }
  });

  it('a gold-chaser whose seat is taken is not forced in, and an excluded visitor never is', async () => {
    const { pool } = makePool(memoryKV(), Math.random);
    await pool.save(chaser(1, 3));
    await pool.save(chaser(2, 4));
    for (let n = 3; n <= 10; n++) await pool.save(plain(n, 1 + (n % 2)));
    for (let k = 0; k < 20; k++) {
      const got = pool.pickStrangers(layout.id, 5, ['v2'], [1, 2, 4]);
      expect(got.some((r) => r.visitorId === 'v1' || r.visitorId === 'v2')).toBe(false);
    }
  });
});

describe('afterlife', () => {
  it('is null for a visitor with no recordings', async () => {
    const { pool } = makePool();
    expect(await pool.afterlife('nobody')).toBeNull();
  });

  it('is null and warns once when the life record is corrupt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool, kv } = makePool();
    await kv.set('life/alice', new Uint8Array([1, 2, 3]));
    expect(await pool.afterlife('alice')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]?.[0] as string).evt).toBe('pool.life.corrupt');
  });

  it('is null when the KV throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await makePool(throwingKV()).pool.afterlife('v1')).toBeNull();
  });

  it('recordOutcomes saves the set recordings', async () => {
    const { pool, kv } = makePool();
    await pool.recordOutcomes(result({ recordings: [recAt(1), recAt(2)] }));
    expect(await kv.list('rec/L1/')).toHaveLength(2);
    expect(pool.pickStrangers('L1', 5, [])).toHaveLength(2);
  });

  it('recordOutcomes increments afterlife counters with compare-and-swap', async () => {
    const { pool } = makePool();
    const mine = recAt(1, { visitorId: 'alice' });
    await pool.save(mine);
    const a = pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 2, drowned: 1 })] }));
    const b = pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 3, drowned: 0 })] }));
    await Promise.all([a, b]);
    expect(await pool.afterlife('alice')).toEqual({ ponds: 2, stolen: 5, drowned: 1, gold: null });
  });

  it('afterlife shows only what happened since markSeen', async () => {
    const { pool } = makePool();
    const mine = recAt(1, { visitorId: 'alice' });
    await pool.save(mine);
    const at = (h: number) => Date.UTC(2026, 11, 3, h, 0);
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 2, drowned: 1, goldFrom: { tzOffsetMin: 0, atMs: at(3) } })] }));
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 1 })] }));
    expect(await pool.afterlife('alice')).toEqual({ ponds: 2, stolen: 3, drowned: 1, gold: { atLocalTime: '3:00 am' } });
    await pool.markSeen('alice');
    expect(await pool.afterlife('alice')).toBeNull();
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 4, drowned: 2 })] }));
    expect(await pool.afterlife('alice')).toEqual({ ponds: 1, stolen: 4, drowned: 2, gold: null });
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { goldFrom: { tzOffsetMin: 0, atMs: at(9) } })] }));
    expect(await pool.afterlife('alice')).toEqual({ ponds: 2, stolen: 4, drowned: 2, gold: { atLocalTime: '9:00 am' } });
  });

  it('markSeen on an unknown visitor is a no-op', async () => {
    const { pool, kv } = makePool();
    await pool.markSeen('nobody');
    expect(await kv.get('life/nobody')).toBeNull();
  });

  it('markSeen survives concurrent outcomes without losing either', async () => {
    const { pool } = makePool();
    const mine = recAt(1, { visitorId: 'alice' });
    await pool.save(mine);
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id)] }));
    await Promise.all([pool.markSeen('alice'), pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 5 })] }))]);
    const after = await pool.afterlife('alice');
    expect(after === null || after.ponds === 1).toBe(true);
    await pool.markSeen('alice');
    expect(await pool.afterlife('alice')).toBeNull();
  });

  it('markSeen logs and swallows KV failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(makePool(throwingKV()).pool.markSeen('alice')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('shows the victim local time of the most recent gold, UTC+7 as minutes east', async () => {
    const { pool } = makePool();
    const mine = recAt(1, { visitorId: 'alice' });
    await pool.save(mine);
    const at = (h: number, m: number) => Date.UTC(2026, 11, 3, h, m);
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { tookGold: true, goldFrom: { tzOffsetMin: 420, atMs: at(21, 12) } })] }));
    expect((await pool.afterlife('alice'))?.gold).toEqual({ atLocalTime: '4:12 am' });
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { goldFrom: { tzOffsetMin: -300, atMs: at(23, 30) } })] }));
    expect((await pool.afterlife('alice'))?.gold).toEqual({ atLocalTime: '6:30 pm' });
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { goldFrom: { tzOffsetMin: 0, atMs: at(1, 0) } })] }));
    expect((await pool.afterlife('alice'))?.gold).toEqual({ atLocalTime: '6:30 pm' });
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id)] }));
    expect((await pool.afterlife('alice'))?.gold).toEqual({ atLocalTime: '6:30 pm' });
  });

  it('finds the owner in the KV when the recording was saved by another process', async () => {
    const kv = memoryKV();
    const mine = recAt(1, { visitorId: 'alice' });
    await makePool(kv).pool.save(mine);
    const other = makePool(kv).pool;
    await other.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 4 })] }));
    expect(await other.afterlife('alice')).toEqual({ ponds: 1, stolen: 4, drowned: 0, gold: null });
  });

  it('ignores an outcome whose recording cannot be found, without throwing', async () => {
    const { pool } = makePool();
    await expect(pool.recordOutcomes(result({ strangerOutcomes: [outcome('ghost')] }))).resolves.toBeUndefined();
  });

  it('recordOutcomes never throws when the KV is down, and logs one warning per failure kind', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pool } = makePool(throwingKV());
    await expect(
      pool.recordOutcomes(result({ recordings: [recAt(1), recAt(2)], strangerOutcomes: [outcome('x'), outcome('y')] })),
    ).resolves.toBeUndefined();
    const evts = warn.mock.calls.map((c) => JSON.parse(c[0] as string).evt);
    expect(new Set(evts).size).toBe(evts.length);
    expect(evts).toContain('pool.save.failed');
  });

  it('one failing recording does not stop the others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = memoryKV();
    let first = true;
    const flaky: KV = {
      ...kv,
      set: (k, d, o) => {
        if (k.startsWith('rec/') && first) {
          first = false;
          return Promise.reject(new Error('blip'));
        }
        return kv.set(k, d, o);
      },
    };
    const { pool } = makePool(flaky);
    await pool.recordOutcomes(result({ recordings: [recAt(1), recAt(2)] }));
    expect(await kv.list('rec/L1/')).toHaveLength(1);
  });

  it('gives up on a life update after repeated conflicts and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kv = memoryKV();
    const mine = recAt(1, { visitorId: 'alice' });
    await makePool(kv).pool.save(mine);
    const stubborn: KV = { ...kv, set: (k, d, o) => (k.startsWith('life/') ? Promise.resolve(false) : kv.set(k, d, o)) };
    const pool = makePool(stubborn).pool;
    await pool.recordOutcomes(result({ strangerOutcomes: [outcome(mine.id, { stolenFrom: 1 })] }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]?.[0] as string).evt).toBe('pool.life.conflict');
  });
});

describe('formatLocalTime', () => {
  it('formats 12-hour clock with am/pm', () => {
    const utc = (h: number, m: number) => Date.UTC(2026, 11, 3, h, m);
    expect(formatLocalTime(utc(0, 5), 0)).toBe('12:05 am');
    expect(formatLocalTime(utc(12, 0), 0)).toBe('12:00 pm');
    expect(formatLocalTime(utc(13, 9), 0)).toBe('1:09 pm');
    expect(formatLocalTime(utc(21, 12), 420)).toBe('4:12 am');
    expect(formatLocalTime(utc(2, 0), -330)).toBe('8:30 pm');
  });
});

describe('validInitials', () => {
  it('accepts ABC and uppercases abc', () => {
    expect(validInitials('ABC')).toBe('ABC');
    expect(validInitials('abc')).toBe('ABC');
    expect(validInitials('zQx')).toBe('ZQX');
  });

  it('rejects wrong length and non A-Z', () => {
    for (const s of ['AB', 'ABCD', '', 'A1C', 'A C', 'ÀBC', 'ßAB', 'A-C', ' ABC']) expect(validInitials(s), s).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(validInitials(undefined as unknown as string)).toBeNull();
    expect(validInitials(42 as unknown as string)).toBeNull();
  });

  it('rejects a blocklist and every persona name, any case', () => {
    for (const s of ['ass', 'FUK', 'Sex', 'kkk']) expect(validInitials(s), s).toBeNull();
    const threeLetter = PERSONAS.map((p) => p.name).filter((n) => n.length === 3);
    expect(threeLetter.length).toBeGreaterThan(0);
    for (const n of threeLetter) {
      expect(validInitials(n)).toBeNull();
      expect(validInitials(n.toLowerCase())).toBeNull();
      expect(validInitials(n.toUpperCase())).toBeNull();
    }
  });
});

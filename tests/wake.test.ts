import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryKV } from '../src/server/pool';
import type { KV } from '../src/server/pool';
import { readLastActivity, wakeLine, writeLastActivity } from '../src/server/wake';

const H = 3_600_000;
const M = 60_000;
const START = 1_765_000_000_000;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('wakeLine', () => {
  it('woke line only when this request woke the instance', () => {
    const lastActivity = START - (3 * H + 12 * M);
    expect(wakeLine(START, START + 4_000, lastActivity, true)).toBe('The pond was asleep for 3 h 12 min. You woke it.');
    // Not the first human, or too long after the start: the instance was already awake.
    expect(wakeLine(START, START + 4_000, lastActivity, false)).toBeNull();
    expect(wakeLine(START, START + 5 * M, lastActivity, true)).toBe('The pond has been awake 5 min.');
  });

  it('awake line otherwise', () => {
    expect(wakeLine(START, START + 2 * H + 14 * M, START - H, false)).toBe('The pond has been awake 2 h 14 min.');
    expect(wakeLine(START, START + 2 * H + 14 * M, null, true)).toBe('The pond has been awake 2 h 14 min.');
  });

  it('null when lastActivity is unknown', () => {
    expect(wakeLine(START, START + 2_000, null, true)).toBeNull();
  });

  it('null when it did not really sleep: activity after the start, or under a minute before it', () => {
    expect(wakeLine(START, START + 2_000, START + 1_000, true)).toBeNull();
    expect(wakeLine(START, START + 2_000, START - 20_000, true)).toBeNull();
  });

  it('null instead of "awake 0 m" in the first minute', () => {
    expect(wakeLine(START, START + 40_000, null, false)).toBeNull();
  });
});

describe('lastActivity in the store', () => {
  it('round-trips', async () => {
    const kv = memoryKV();
    expect(await readLastActivity(kv, 800)).toBeNull();
    await writeLastActivity(kv, START);
    expect(await readLastActivity(kv, 800)).toBe(START);
  });

  it('is null on a slow or failing store, and says so through the injected log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.fn();
    const hang: KV = { get: () => new Promise(() => {}), set: async () => true, list: async () => [] };
    expect(await readLastActivity(hang, 20, log)).toBeNull();
    const boom: KV = { get: () => Promise.reject(new Error('down')), set: () => Promise.reject(new Error('down')), list: async () => [] };
    expect(await readLastActivity(boom, 800, log)).toBeNull();
    await expect(writeLastActivity(boom, START, log)).resolves.toBeUndefined();
    expect(log.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['warn', 'wake.read.timeout'],
      ['warn', 'wake.read.failed'],
      ['warn', 'wake.write.failed'],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });
});

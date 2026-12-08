import { describe, expect, it, vi } from 'vitest';
import { healthReport, openStorage } from '../src/server/storage';
import { memoryKV } from '../src/server/pool';
import type { KV } from '../src/server/pool';

describe('openStorage', () => {
  it('uses Blobs, per deploy context, and logs nothing', () => {
    const log = vi.fn();
    const kv: KV = memoryKV();
    const names: string[] = [];
    const s = openStorage('production', (name) => (names.push(name), kv), log);
    expect(s.mode).toBe('blobs');
    expect(s.kv).toBe(kv);
    expect(names).toEqual(['echo-pond-production']);
    expect(log).not.toHaveBeenCalled();
  });

  it('falls back to memory with one structured error when Blobs cannot be opened', () => {
    const log = vi.fn();
    const s = openStorage('production', () => {
      throw new Error('no blobs context');
    }, log);
    expect(s.mode).toBe('memory');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('error', 'kv.memory', { why: 'blobs unavailable', context: 'production', err: 'Error: no blobs context' });
  });

  it('falls back to memory with one structured error when the request has no deploy context', () => {
    const log = vi.fn();
    const open = vi.fn();
    const s = openStorage(undefined, open, log);
    expect(s.mode).toBe('memory');
    expect(open).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('error', 'kv.memory', { why: 'no deploy context', context: null });
  });
});

describe('healthReport', () => {
  it('says which storage this instance writes recordings to, and nothing about visitors', () => {
    expect(healthReport('blobs')).toEqual({ ok: true, storage: 'blobs' });
    expect(healthReport('memory')).toEqual({ ok: true, storage: 'memory' });
  });
});

import type { Log } from './log.ts';
import { memoryKV, storeName } from './pool.ts';
import type { KV } from './pool.ts';

/*
 * Where recordings and afterlife counters live. Production must use Blobs: on memory, every
 * recording is lost each time the instance sleeps, and every visitor meets bots. So falling back
 * is an error in the logs, and /api/health says which one this instance uses.
 */

export type StorageMode = 'blobs' | 'memory';

/** open: the Blobs adapter for a store name (blobsKV). Never throws. */
export function openStorage(deployContext: string | undefined, open: (name: string) => KV, log: Log): { kv: KV; mode: StorageMode } {
  if (!deployContext) {
    log('error', 'kv.memory', { why: 'no deploy context', context: null });
    return { kv: memoryKV(), mode: 'memory' };
  }
  try {
    return { kv: open(storeName(deployContext)), mode: 'blobs' };
  } catch (err) {
    log('error', 'kv.memory', { why: 'blobs unavailable', context: deployContext, err: String(err) });
    return { kv: memoryKV(), mode: 'memory' };
  }
}

/** GET /api/health. */
export function healthReport(mode: StorageMode): { ok: true; storage: StorageMode } {
  return { ok: true, storage: mode };
}

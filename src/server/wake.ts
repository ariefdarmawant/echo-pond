import { awake, woke } from '../shared/copy.ts';
import { consoleLog } from './log.ts';
import type { Log } from './log.ts';
import type { KV } from './pool.ts';

/*
 * The wake line is true by construction. An instance that started moments ago and is meeting its
 * first human was woken by that human (instances stop after a few idle minutes), and how long the
 * pond slept is the gap between the last activity any instance recorded and this start.
 */

/** A start this recent, meeting its first human, was caused by that human. */
export const WAKE_WINDOW_MS = 30_000;
export const LAST_ACTIVITY_KEY = 'meta/lastActivity';
/** Under a minute there is nothing honest to say ("asleep for 0 m" is a restart, not sleep). */
const MIN_SAID_MS = 60_000;

export function wakeLine(startedAtMs: number, nowMs: number, lastActivityMs: number | null, firstHumanThisInstance: boolean): string | null {
  if (firstHumanThisInstance && nowMs - startedAtMs < WAKE_WINDOW_MS) {
    if (lastActivityMs === null) return null;
    const slept = startedAtMs - lastActivityMs;
    return slept >= MIN_SAID_MS ? woke(slept) : null;
  }
  const up = nowMs - startedAtMs;
  return up >= MIN_SAID_MS ? awake(up) : null;
}

/** Wall-clock ms of the last recorded activity, or null if unknown, unreadable or slower than timeoutMs. Never throws. */
export async function readLastActivity(kv: KV, timeoutMs: number, log: Log = consoleLog): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const hit = await Promise.race([kv.get(LAST_ACTIVITY_KEY), timeout]);
    if (hit === 'timeout') {
      log('warn', 'wake.read.timeout', { ms: timeoutMs });
      return null;
    }
    if (hit === null) return null;
    const ms = Number(new TextDecoder().decode(hit.data));
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch (err) {
    log('warn', 'wake.read.failed', { err: String(err) });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Best effort. Never throws. */
export async function writeLastActivity(kv: KV, atMs: number, log: Log = consoleLog): Promise<void> {
  try {
    await kv.set(LAST_ACTIVITY_KEY, new TextEncoder().encode(String(Math.round(atMs))));
  } catch (err) {
    log('warn', 'wake.write.failed', { err: String(err) });
  }
}

import { getStore } from '@netlify/blobs';
import { decodeRecording, encodeRecording } from '../shared/codec.ts';
import { formatLocalTime } from '../shared/copy.ts';
import type { Afterlife } from '../shared/protocol.ts';
import type { Recording } from '../shared/types.ts';
import { PERSONAS } from './bot.ts';
import { goldPresentId } from './director.ts';
import type { RecordingSource, SetResult } from './pond.ts';
import { originSeat, shuffled } from './seats.ts';
import { LAYOUTS } from '../shared/layouts.ts';

/**
 * Recording pool and afterlife, kept in Netlify Blobs.
 *
 *   rec/{layoutId}/{recordingId}  encoded Recording, written once (onlyIfNew)
 *   life/{visitorId}              JSON counters for that visitor's echoes, updated by compare-and-swap
 *
 * Nothing here is on the tick path. Reads happen in `warm` (async, cached per layout) and
 * `pickStrangers` is synchronous from that cache. Every KV failure is logged and swallowed: with the
 * pool empty the pond fills its stranger seats with labelled bots.
 */

export interface KV {
  get(key: string): Promise<{ data: Uint8Array; etag: string } | null>;
  /** Resolves true if written. false means a condition failed (key exists for onlyIfNew, etag mismatch or key missing for onlyIfMatch). Passing both options throws. */
  set(key: string, data: Uint8Array, opts?: { onlyIfNew?: boolean; onlyIfMatch?: string }): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
}

export function storeName(deployContext: string): string {
  return `echo-pond-${deployContext}`;
}

/** Thin adapter over a strongly consistent Blobs store. Not unit-tested against the real service. */
export function blobsKV(name: string): KV {
  const store = getStore({ name, consistency: 'strong' });
  return {
    async get(key) {
      const hit = await store.getWithMetadata(key, { type: 'arrayBuffer' });
      if (hit === null || hit === undefined) return null;
      if (hit.etag === undefined) throw new Error(`blobs: no etag for ${key}`);
      return { data: new Uint8Array(hit.data), etag: hit.etag };
    },
    async set(key, data, opts) {
      if (opts?.onlyIfNew && opts.onlyIfMatch !== undefined) throw new Error('kv: onlyIfNew and onlyIfMatch are mutually exclusive');
      const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
      const res = await store.set(
        key,
        body,
        opts?.onlyIfMatch !== undefined ? { onlyIfMatch: opts.onlyIfMatch } : opts?.onlyIfNew ? { onlyIfNew: true } : undefined,
      );
      return res.modified;
    },
    async list(prefix) {
      const { blobs } = await store.list({ prefix });
      return blobs.map((b) => b.key);
    },
  };
}

/** In-process KV for tests and local dev, with the same etag, onlyIfNew and onlyIfMatch behaviour as Blobs. */
export function memoryKV(): KV {
  const map = new Map<string, { data: Uint8Array; etag: string }>();
  let version = 0;
  return {
    async get(key) {
      const hit = map.get(key);
      return hit === undefined ? null : { data: hit.data.slice(), etag: hit.etag };
    },
    async set(key, data, opts) {
      if (opts?.onlyIfNew && opts.onlyIfMatch !== undefined) throw new Error('kv: onlyIfNew and onlyIfMatch are mutually exclusive');
      const cur = map.get(key);
      if (opts?.onlyIfNew && cur !== undefined) return false;
      if (opts?.onlyIfMatch !== undefined && (cur === undefined || cur.etag !== opts.onlyIfMatch)) return false;
      map.set(key, { data: data.slice(), etag: `"${++version}"` });
      return true;
    },
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

/** Most recordings kept per layout in memory. */
const POOL_PER_LAYOUT = 40;
/** pickStrangers draws at random from this many of the newest eligible recordings. */
const PICK_WINDOW = 20;
const REFRESH_MS = 10 * 60_000;
/** Wait after a failed warm before trying the KV again for that layout. */
const RETRY_AFTER_FAILURE_MS = 30_000;
/** A life update is one try plus this many retries after losing the compare-and-swap. */
const LIFE_RETRIES = 3;

export type { Afterlife };

/** Counters as of the visitor's last visit, and when the newest gold was taken by then. */
interface Seen {
  ponds: number;
  stolen: number;
  drowned: number;
  goldAtMs: number | null;
}

/** Cumulative counters plus the `seen` snapshot; the afterlife is the difference. */
interface Life {
  ponds: number;
  stolen: number;
  drowned: number;
  gold: { atLocalTime: string; atMs: number } | null;
  seen: Seen;
}

const NEVER_SEEN: Seen = { ponds: 0, stolen: 0, drowned: 0, goldAtMs: null };
const EMPTY_LIFE: Life = { ponds: 0, stolen: 0, drowned: 0, gold: null, seen: NEVER_SEEN };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function parseLife(data: Uint8Array): Life | null {
  const life = tryParseLife(data);
  if (life === null) console.warn(JSON.stringify({ evt: 'pool.life.corrupt', bytes: data.byteLength }));
  return life;
}

function tryParseLife(data: Uint8Array): Life | null {
  try {
    const j: unknown = JSON.parse(textDecoder.decode(data));
    if (typeof j !== 'object' || j === null) return null;
    const o = j as Record<string, unknown>;
    const g = o.gold;
    const gold =
      typeof g === 'object' && g !== null && typeof (g as Record<string, unknown>).atLocalTime === 'string' && Number.isFinite((g as Record<string, unknown>).atMs)
        ? { atLocalTime: (g as { atLocalTime: string }).atLocalTime, atMs: (g as { atMs: number }).atMs }
        : null;
    if (![o.ponds, o.stolen, o.drowned].every((n) => Number.isFinite(n))) return null;
    const sn = o.seen;
    const s = typeof sn === 'object' && sn !== null ? (sn as Record<string, unknown>) : null;
    const seen: Seen =
      s !== null && [s.ponds, s.stolen, s.drowned].every((n) => Number.isFinite(n))
        ? { ponds: s.ponds as number, stolen: s.stolen as number, drowned: s.drowned as number, goldAtMs: Number.isFinite(s.goldAtMs) ? (s.goldAtMs as number) : null }
        : NEVER_SEEN;
    return { ponds: o.ponds as number, stolen: o.stolen as number, drowned: o.drowned as number, gold, seen };
  } catch {
    return null;
  }
}

/** Wall-clock time at the victim, like "4:12 am" (see copy.formatLocalTime). */
export { formatLocalTime };

const BLOCKED_INITIALS = new Set(['ASS', 'CNT', 'CUM', 'DIK', 'FAG', 'FCK', 'FUC', 'FUK', 'KKK', 'NIG', 'NZI', 'SEX', 'SHT', 'TIT', 'WTF']);
const PERSONA_NAMES = new Set(PERSONAS.map((p) => p.name.toUpperCase()));

/** Three letters A-Z (uppercased), not a bot's name and not on the short blocklist; otherwise null. */
export function validInitials(s: string): string | null {
  if (typeof s !== 'string' || !/^[A-Za-z]{3}$/.test(s)) return null;
  const up = s.toUpperCase();
  return BLOCKED_INITIALS.has(up) || PERSONA_NAMES.has(up) ? null : up;
}

interface LayoutCache {
  /** Newest first. */
  recs: Recording[];
  nextWarmAt: number;
  /** A load from the KV has succeeded at least once, so `recs` reflects what the store holds. */
  loaded: boolean;
}

function scoopsPresent(r: Recording, presentId: number): boolean {
  return r.events.some((e) => e.kind === 'scoop' && e.presentId === presentId);
}

/**
 * Orders `rec/{layout}/{id}` keys and ids newest first. An id is `<base-36 ms>-<random suffix>` (see
 * recordingId) and the suffix length varies, so only the time prefix is compared (by length, then
 * lexicographically); equal times fall back to the full id for a stable order.
 */
function newestFirst(a: string, b: string): number {
  const ta = timePrefix(a);
  const tb = timePrefix(b);
  if (ta.length !== tb.length) return tb.length - ta.length;
  if (ta !== tb) return ta < tb ? 1 : -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

function timePrefix(keyOrId: string): string {
  const id = keyOrId.slice(keyOrId.lastIndexOf('/') + 1);
  const dash = id.indexOf('-');
  return dash < 0 ? id : id.slice(0, dash);
}

export class RecordingPool implements RecordingSource {
  private readonly layouts = new Map<string, LayoutCache>();
  private readonly loading = new Map<string, Promise<void>>();

  private readonly kv: KV;
  private readonly rng: () => number;
  private readonly now: () => number;

  constructor(kv: KV, rng: () => number, now: () => number) {
    this.kv = kv;
    this.rng = rng;
    this.now = now;
  }

  /** Loads the newest 40 recordings for the layout into memory, at most once per 10 minutes. Never throws. */
  warm(layoutId: string): Promise<void> {
    const cache = this.layouts.get(layoutId);
    if (cache !== undefined && this.now() < cache.nextWarmAt) return Promise.resolve();
    let p = this.loading.get(layoutId);
    if (p === undefined) {
      p = this.load(layoutId).finally(() => this.loading.delete(layoutId));
      this.loading.set(layoutId, p);
    }
    return p;
  }

  private async load(layoutId: string): Promise<void> {
    const cache = this.cacheFor(layoutId);
    try {
      const keys = (await this.kv.list(`rec/${layoutId}/`)).sort(newestFirst).slice(0, POOL_PER_LAYOUT);
      const blobs = await Promise.all(keys.map((k) => this.kv.get(k)));
      let undecodable = 0;
      const loaded: Recording[] = [];
      for (const blob of blobs) {
        if (blob === null) continue;
        try {
          loaded.push(decodeRecording(blob.data));
        } catch {
          undecodable++;
        }
      }
      if (undecodable > 0) console.warn(JSON.stringify({ evt: 'pool.decode.failed', layout: layoutId, count: undecodable }));
      cache.recs = this.merge(cache.recs, loaded);
      cache.nextWarmAt = this.now() + REFRESH_MS;
      cache.loaded = true;
    } catch (err) {
      cache.nextWarmAt = this.now() + RETRY_AFTER_FAILURE_MS;
      console.warn(JSON.stringify({ evt: 'pool.warm.failed', layout: layoutId, err: String(err) }));
    }
  }

  /** A load of this layout from the KV has succeeded at least once on this instance. */
  loadedOnce(layoutId: string): boolean {
    return this.layouts.get(layoutId)?.loaded === true;
  }

  /** The layout's pool is known to hold no recordings at all: it loaded, and found none. */
  knownEmpty(layoutId: string): boolean {
    const cache = this.layouts.get(layoutId);
    return cache !== undefined && cache.loaded && cache.recs.length === 0;
  }

  async save(rec: Recording): Promise<void> {
    await this.kv.set(`rec/${rec.layoutId}/${rec.id}`, encodeRecording(rec), { onlyIfNew: true });
    const cache = this.cacheFor(rec.layoutId);
    cache.recs = this.merge(cache.recs, [rec]);
  }

  /**
   * Synchronous, from the warmed cache. A random pick among the newest recordings; never throws.
   * When any eligible run (on a free origin seat, if given) scoops the layout's gold, one such run
   * is always included, so the director has a stranger to stage the reveal on.
   */
  pickStrangers(layoutId: string, n: number, excludeVisitorIds: string[], freeOrigins?: readonly number[]): Recording[] {
    try {
      if (n <= 0) return [];
      const excluded = new Set(excludeVisitorIds);
      const all = (this.layouts.get(layoutId)?.recs ?? []).filter((r) => !excluded.has(r.visitorId));
      const layout = LAYOUTS.find((l) => l.id === layoutId);
      const open = freeOrigins === undefined || layout === undefined ? null : new Set(freeOrigins);
      // One run per free seat: a stranger replays from the spawn it was recorded at.
      const fits = (r: Recording): boolean => open === null || layout === undefined || open.has(originSeat(r, layout));
      const gold = layout === undefined ? null : goldPresentId(layout);
      const chasers = gold === null ? [] : all.filter((r) => fits(r) && scoopsPresent(r, gold));
      const lead = chasers.length === 0 ? [] : [chasers[Math.min(chasers.length - 1, Math.floor(this.rng() * chasers.length))] as Recording];
      const order = [...lead, ...shuffled(all.slice(0, PICK_WINDOW), this.rng).filter((r) => r !== lead[0])];
      const out: Recording[] = [];
      for (const r of order) {
        if (out.length >= n) break;
        if (open !== null && layout !== undefined && !open.delete(originSeat(r, layout))) continue;
        out.push(r);
      }
      return out;
    } catch (err) {
      console.warn(JSON.stringify({ evt: 'pool.pick.failed', layout: layoutId, err: String(err) }));
      return [];
    }
  }

  /** Saves the set's recordings and credits each stranger echo's owner. Never throws; one warning per failure kind. */
  async recordOutcomes(r: SetResult): Promise<void> {
    const failures = new Map<string, { count: number; err: string }>();
    const fail = (evt: string, err: unknown) => {
      const f = failures.get(evt);
      if (f === undefined) failures.set(evt, { count: 1, err: String(err) });
      else f.count++;
    };
    for (const rec of r.recordings) {
      try {
        await this.save(rec);
      } catch (err) {
        fail('pool.save.failed', err);
      }
    }
    for (const o of r.strangerOutcomes) {
      let owner: string | null;
      try {
        owner = await this.ownerOf(r.layoutId, o.recordingId);
      } catch (err) {
        fail('pool.owner.failed', err);
        continue;
      }
      if (owner === null) {
        fail('pool.owner.missing', o.recordingId);
        continue;
      }
      try {
        if (!(await this.updateLife(owner, o))) fail('pool.life.conflict', 'compare-and-swap kept losing');
      } catch (err) {
        fail('pool.life.failed', err);
      }
    }
    for (const [evt, f] of failures) console.warn(JSON.stringify({ evt, layout: r.layoutId, count: f.count, err: f.err }));
  }

  /** What happened to the visitor's echoes since their last markSeen (everything, if never). Null if nothing did. */
  async afterlife(visitorId: string): Promise<Afterlife | null> {
    try {
      const hit = await this.kv.get(`life/${visitorId}`);
      const life = hit === null ? null : parseLife(hit.data);
      if (life === null || life.ponds <= life.seen.ponds) return null;
      const newGold = life.gold !== null && (life.seen.goldAtMs === null || life.gold.atMs > life.seen.goldAtMs);
      return {
        ponds: life.ponds - life.seen.ponds,
        stolen: life.stolen - life.seen.stolen,
        drowned: life.drowned - life.seen.drowned,
        gold: newGold && life.gold !== null ? { atLocalTime: life.gold.atLocalTime } : null,
      };
    } catch (err) {
      console.warn(JSON.stringify({ evt: 'pool.afterlife.failed', err: String(err) }));
      return null;
    }
  }

  /** Call once the afterlife line has been shown: the next afterlife covers only what happens after this. Never throws. */
  async markSeen(visitorId: string): Promise<void> {
    try {
      const done = await this.updateLifeWith(visitorId, (life) => ({
        ...life,
        seen: { ponds: life.ponds, stolen: life.stolen, drowned: life.drowned, goldAtMs: life.gold?.atMs ?? null },
      }), false);
      if (!done) console.warn(JSON.stringify({ evt: 'pool.seen.conflict', visitor: visitorId }));
    } catch (err) {
      console.warn(JSON.stringify({ evt: 'pool.seen.failed', err: String(err) }));
    }
  }

  private cacheFor(layoutId: string): LayoutCache {
    let c = this.layouts.get(layoutId);
    if (c === undefined) {
      c = { recs: [], nextWarmAt: 0, loaded: false };
      this.layouts.set(layoutId, c);
    }
    return c;
  }

  /** Union by id, newest first, capped. */
  private merge(a: Recording[], b: Recording[]): Recording[] {
    const byId = new Map<string, Recording>();
    for (const r of [...a, ...b]) byId.set(r.id, r);
    return [...byId.values()].sort((x, y) => y.createdAt - x.createdAt || newestFirst(x.id, y.id)).slice(0, POOL_PER_LAYOUT);
  }

  /** From the cache, else a direct read of the key (the SetResult carries the layout, so no scan is needed). */
  private async ownerOf(layoutId: string, recordingId: string): Promise<string | null> {
    const cached = this.layouts.get(layoutId)?.recs.find((r) => r.id === recordingId);
    if (cached !== undefined) return cached.visitorId;
    const hit = await this.kv.get(`rec/${layoutId}/${recordingId}`);
    if (hit === null) return null;
    try {
      return decodeRecording(hit.data).visitorId;
    } catch {
      return null;
    }
  }

  /** Adds one stranger outcome to the owner's life. Resolves false if the compare-and-swap lost every attempt. */
  private updateLife(visitorId: string, o: SetResult['strangerOutcomes'][number]): Promise<boolean> {
    return this.updateLifeWith(visitorId, (prev) => {
      const gold =
        o.goldFrom !== null && (prev.gold === null || o.goldFrom.atMs >= prev.gold.atMs)
          ? { atLocalTime: formatLocalTime(o.goldFrom.atMs, o.goldFrom.tzOffsetMin), atMs: o.goldFrom.atMs }
          : prev.gold;
      return { ...prev, ponds: prev.ponds + 1, stolen: prev.stolen + o.stolenFrom, drowned: prev.drowned + o.drowned, gold };
    }, true);
  }

  /**
   * Read-modify-write of life/{visitorId} by compare-and-swap, one try plus LIFE_RETRIES. With
   * createIfMissing false a visitor with no life is left alone. Resolves false if every attempt lost.
   */
  private async updateLifeWith(visitorId: string, change: (life: Life) => Life, createIfMissing: boolean): Promise<boolean> {
    const key = `life/${visitorId}`;
    for (let attempt = 0; attempt <= LIFE_RETRIES; attempt++) {
      const hit = await this.kv.get(key);
      if (hit === null && !createIfMissing) return true;
      const next = change((hit === null ? null : parseLife(hit.data)) ?? EMPTY_LIFE);
      const ok = await this.kv.set(key, textEncoder.encode(JSON.stringify(next)), hit === null ? { onlyIfNew: true } : { onlyIfMatch: hit.etag });
      if (ok) return true;
    }
    return false;
  }
}

import { MAX_MESSAGE_BYTES, decodeInput, encodeSnapshot } from '../shared/codec.ts';
import { MAX_PONDS, SIM_HZ, SNAPSHOT_HZ } from '../shared/constants.ts';
import { LAYOUTS } from '../shared/layouts.ts';
import { createFixedStep } from '../shared/loop.ts';
import {
  CLOSE_INTERNAL,
  CLOSE_POLICY,
  CLOSE_REPLACED,
  CLOSE_RESTART,
  CLOSE_TRY_LATER,
  parseClientControl,
  validVisitorId,
} from '../shared/protocol.ts';
import type { ServerMessage } from '../shared/protocol.ts';
import { PERSONAS } from './bot.ts';
import { assignPond } from './lobby.ts';
import { Pond } from './pond.ts';
import type { Joiner, SetResult } from './pond.ts';
import { validInitials } from './pool.ts';
import type { KV, RecordingPool } from './pool.ts';
import { consoleLog } from './log.ts';
import type { Log } from './log.ts';
import { WAKE_WINDOW_MS, readLastActivity, wakeLine, writeLastActivity } from './wake.ts';

/*
 * The hub connects sockets to ponds. One global fixed-step loop ticks every pond at SIM_HZ; every
 * SNAPSHOT_HZ it sends each viewer its roster (when changed), the pond's events, any reveal for
 * them, then a binary snapshot. Nothing here writes storage on the tick path: set results, the
 * afterlife mark and lastActivity go out as background work.
 *
 * A session is one seat in one pond. It outlives its socket by the pond's seat hold: a socket that
 * comes back with the session's seat token inside the hold gets the same seat. A finished set waits
 * INITIALS_WINDOW_MS for initials, then its recordings are saved, once. An empty pond keeps ticking
 * until its set ends (so its recordings are saved), then it is dropped; the loop stops with no ponds.
 */

/** The server side of one client connection, as the hub needs it. */
export interface HubSocket {
  send(data: string | Uint8Array): void;
  close(code: number, reason?: string): void;
  onMessage(cb: (data: string | Uint8Array) => void): void;
  onClose(cb: () => void): void;
  /** Bytes queued but not yet sent; snapshots are skipped while a slow client is behind. */
  readonly bufferedAmount?: number;
}

export interface ConnectMeta {
  visitorId: string;
  /** Minutes east of UTC. */
  tzOffsetMin: number;
  country: string | null;
  seatToken: string | null;
}

export interface HubDeps {
  pool: RecordingPool;
  kv: KV;
  /** Wall clock, ms. */
  now(): number;
  rng(): number;
  /** When this instance started (wall clock, ms), for the wake line. */
  startedAtMs: number;
  /** Starts the global loop, calling step(dt seconds) once per sim step; returns a stop function. */
  startClock?(step: (dt: number) => void): () => void;
  /** Keeps the instance alive while background work runs (context.waitUntil). */
  keepAlive?(work: Promise<unknown>): void;
  maxSockets?: number;
  newId?(): string;
  log?: Log;
}

export const MAX_SOCKETS = 150;
export const INPUTS_PER_SEC = 40;
const CONTROLS_PER_SEC = 10;
/** A finished set waits this long for initials before its recordings are saved. */
export const INITIALS_WINDOW_MS = 15_000;
/** Longest a connecting socket waits on storage (a pool refresh) before it is placed anyway. */
const CONNECT_READ_TIMEOUT_MS = 800;
/**
 * On a cold instance the pool has never loaded, and strangers are picked once, when the set starts:
 * placing the first human before the load means a whole set of bots. It is worth a longer wait.
 */
const COLD_POOL_WAIT_MS = 3_000;
/** The wake line's lastActivity read, on an instance's first Blobs call (only ever made on a cold start). */
const WAKE_READ_TIMEOUT_MS = 2_000;
const SEND_BACKLOG_BYTES = 64 * 1024;
const SETTLE_TIMEOUT_MS = 30_000;
/** How long shutdown waits for the lastActivity write before closing sockets. */
const SHUTDOWN_WRITE_TIMEOUT_MS = 500;
/** While any socket is open, lastActivity is refreshed this often, so a crash still leaves a recent mark. */
const HEARTBEAT_MS = 60_000;
const HOUSEKEEP_SEC = 1;
const POLL_MS = 5;
const EPS = 1e-9;

/** Persona names plus a few more, so a human's name says nothing about what they are. */
const NAMES = [...PERSONAS.map((p) => p.name), 'Kenji', 'Ada', 'Ivo', 'Juno', 'Lark', 'Nell', 'Otto', 'Rue', 'Sami', 'Tove', 'Vera', 'Yara', 'Zeb', 'Hal'];

const textEncoder = new TextEncoder();

/** A token bucket: `perSec` sustained, bursts up to `perSec`. */
export interface Bucket {
  tokens: number;
  at: number;
}

export function newBucket(perSec: number, nowMs: number): Bucket {
  return { tokens: perSec, at: nowMs };
}

/** Takes one token if there is one. */
export function takeToken(b: Bucket, nowMs: number, perSec: number): boolean {
  b.tokens = Math.min(perSec, b.tokens + (Math.max(0, nowMs - b.at) / 1000) * perSec);
  b.at = nowMs;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

/** The real global loop: whole SIM_HZ steps detected from a fast poll; a stall drops its backlog. */
export function startFixedClock(step: (dt: number) => void): () => void {
  const fixed = createFixedStep(SIM_HZ);
  fixed.advance(performance.now());
  const timer = setInterval(() => {
    try {
      const n = fixed.advance(performance.now());
      for (let i = 0; i < n; i++) step(1 / SIM_HZ);
    } catch (err) {
      console.error(JSON.stringify({ evt: 'hub.loop.failed', err: String(err) }));
    }
  }, POLL_MS);
  return () => clearInterval(timer);
}

function loopMark(pond: Pond): string {
  return `${pond.phase}:${pond.loopIndex}`;
}

function messageBytes(data: string | Uint8Array): number {
  if (typeof data !== 'string') return data.byteLength;
  // UTF-8 is at least one byte per UTF-16 unit, so a long string is over without encoding it.
  return data.length > MAX_MESSAGE_BYTES ? data.length : textEncoder.encode(data).byteLength;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    });
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface Conn {
  ws: HubSocket;
  open: boolean;
  session: Session | null;
  inputs: Bucket;
  controls: Bucket;
  /** The last roster message sent, to send it again only when it changes. */
  rosterSent: string;
  /** markSeen has been called for this connection's first set end. */
  seenMarked: boolean;
}

interface Session {
  id: string;
  token: string;
  visitorId: string;
  tzOffsetMin: number;
  country: string | null;
  name: string;
  pondId: string;
  conn: Conn | null;
  initials: string | null;
}

interface PondEntry {
  pond: Pond;
  sessions: Set<string>;
  /** Phase and loop last seen, to resend every roster when a loop starts. */
  loopMark: string;
}

interface PendingSave {
  result: SetResult;
  dueAt: number;
}

export class Hub {
  private readonly ponds = new Map<string, PondEntry>();
  private readonly sessions = new Map<string, Session>();
  private readonly tokens = new Map<string, Session>();
  private readonly conns = new Set<Conn>();
  private readonly inflight = new Set<Promise<void>>();
  private pending: PendingSave[] = [];
  private stopClock: (() => void) | null = null;
  private snapAcc = 0;
  private houseAcc = 0;
  private pondSeq = 0;
  private sawHuman = false;
  private lastHeartbeatAt = -Infinity;
  /** The pond being torn down after a failure: its set is saved, but nothing is sent to its players. */
  private failingPond: string | null = null;
  private stopping = false;
  private stopped: Promise<void> | null = null;
  private readonly maxSockets: number;
  private readonly newId: () => string;
  private readonly log: Log;
  private readonly deps: HubDeps;

  constructor(deps: HubDeps) {
    this.deps = deps;
    this.maxSockets = deps.maxSockets ?? MAX_SOCKETS;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.log = deps.log ?? consoleLog;
  }

  /** Places the socket in a pond (resolves once placed or refused). Never rejects. */
  async connect(ws: HubSocket, meta: ConnectMeta): Promise<void> {
    if (this.stopping) return this.safeClose(ws, CLOSE_RESTART, 'Server restarting');
    if (!validVisitorId(meta.visitorId)) return this.safeClose(ws, CLOSE_POLICY, 'Bad visitor id');
    if (this.conns.size >= this.maxSockets) {
      this.log('warn', 'hub.full', { reason: 'sockets', sockets: this.conns.size });
      return this.refuse(ws);
    }
    const now = this.deps.now();
    const conn: Conn = {
      ws,
      open: true,
      session: null,
      inputs: newBucket(INPUTS_PER_SEC, now),
      controls: newBucket(CONTROLS_PER_SEC, now),
      rosterSent: '',
      seenMarked: false,
    };
    this.conns.add(conn);
    ws.onClose(() => this.onClose(conn));
    ws.onMessage((d) => this.onMessage(conn, d));

    // A socket with a seat token was playing a moment ago (on this or a restarted instance): it woke nothing.
    const first = !this.sawHuman && meta.seatToken === null;
    this.sawHuman = true;
    const readWake = first && now - this.deps.startedAtMs < WAKE_WINDOW_MS;
    const poolWaitMs = LAYOUTS.every((l) => this.deps.pool.loadedOnce(l.id)) ? CONNECT_READ_TIMEOUT_MS : COLD_POOL_WAIT_MS;
    try {
      const [lastActivity] = await Promise.all([
        readWake ? readLastActivity(this.deps.kv, WAKE_READ_TIMEOUT_MS, this.log) : Promise.resolve(null),
        withTimeout(this.warmAll(), poolWaitMs),
      ]);
      if (!conn.open || this.stopping) return;
      const wake = wakeLine(this.deps.startedAtMs, this.deps.now(), lastActivity, first);
      if (!this.place(conn, meta, wake)) {
        this.log('warn', 'hub.full', { reason: 'ponds', ponds: this.ponds.size });
        this.refuse(ws);
      }
    } catch (err) {
      this.log('error', 'hub.connect.failed', { err: String(err) });
      this.safeClose(ws, CLOSE_INTERNAL, 'Internal error');
    }
  }

  /**
   * The wake line for a page about to show its title, before any socket. It counts as the first
   * human of this instance (so the socket that follows is not told it woke the pond again). hasSeat:
   * the page is a reload of a seat in play, which woke nothing. Never rejects.
   */
  async pageWake(hasSeat: boolean): Promise<string | null> {
    // A page is seconds ahead of its socket: start loading the pool now, so the first set has strangers.
    this.prewarm();
    const first = !this.sawHuman && !hasSeat;
    this.sawHuman = true;
    const readWake = first && this.deps.now() - this.deps.startedAtMs < WAKE_WINDOW_MS;
    try {
      const lastActivity = readWake ? await readLastActivity(this.deps.kv, WAKE_READ_TIMEOUT_MS, this.log) : null;
      return wakeLine(this.deps.startedAtMs, this.deps.now(), lastActivity, first);
    } catch (err) {
      this.log('warn', 'hub.pageWake.failed', { err: String(err) });
      return null;
    }
  }

  /** Starts loading every layout's recordings in the background (a no-op while the cache is fresh). Never throws. */
  prewarm(): void {
    if (this.stopping) return;
    this.background(this.warmAll());
  }

  private warmAll(): Promise<unknown> {
    return Promise.all(LAYOUTS.map((l) => this.deps.pool.warm(l.id)));
  }

  /** One sim step for every pond; snapshots and messages go out at SNAPSHOT_HZ. */
  tick(dt: number): void {
    if (this.stopping) return;
    for (const [id, entry] of [...this.ponds]) {
      try {
        entry.pond.tick(dt);
      } catch (err) {
        this.failPond(id, err);
      }
    }
    this.snapAcc += dt * SNAPSHOT_HZ;
    if (this.snapAcc >= 1 - EPS) {
      // At most one round per step; after a stall the backlog is not replayed.
      this.snapAcc = Math.min(this.snapAcc - 1, 1 - EPS * 2);
      for (const [id, entry] of [...this.ponds]) {
        try {
          this.flushPond(entry);
        } catch (err) {
          this.failPond(id, err);
        }
      }
    }
    this.houseAcc += dt;
    if (this.houseAcc >= HOUSEKEEP_SEC - EPS) {
      this.houseAcc = 0;
      this.housekeep();
    }
  }

  /**
   * Stops the loop, reports every running set and saves what is pending, records lastActivity
   * (waiting up to SHUTDOWN_WRITE_TIMEOUT_MS, so clients reconnecting to a fresh instance are not told
   * they woke it), then closes every socket with 1012 so clients reconnect at once. Resolves when the
   * saves settle (bounded). Safe to call twice.
   */
  async shutdown(): Promise<void> {
    await this.stop();
    await this.settled();
  }

  /**
   * The first half of shutdown: everything up to and including closing the sockets, without waiting
   * for the saves. Returns the same promise when called again.
   */
  stop(): Promise<void> {
    this.stopped ??= this.stopNow();
    return this.stopped;
  }

  private async stopNow(): Promise<void> {
    this.stopping = true;
    this.stopClock?.();
    this.stopClock = null;
    for (const [id, entry] of this.ponds) {
      try {
        entry.pond.closeSet();
      } catch (err) {
        this.log('error', 'hub.closeSet.failed', { pond: id, err: String(err) });
      }
    }
    for (const p of this.pending) this.flushSave(p);
    this.pending = [];
    const sockets = this.conns.size;
    if (sockets > 0) {
      const write = writeLastActivity(this.deps.kv, this.deps.now(), this.log);
      this.background(write);
      await withTimeout(write, SHUTDOWN_WRITE_TIMEOUT_MS);
    }
    for (const conn of [...this.conns]) this.safeClose(conn.ws, CLOSE_RESTART, 'Server restarting');
    this.log('info', 'hub.shutdown', { sockets, ponds: this.ponds.size, saving: this.inflight.size });
  }

  /** Resolves when background work started so far (and anything it starts) has settled, or after a cap. */
  async settled(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<'cap'>((resolve) => {
      timer = setTimeout(() => resolve('cap'), SETTLE_TIMEOUT_MS);
    });
    try {
      while (this.inflight.size > 0) {
        const r = await Promise.race([Promise.allSettled([...this.inflight]), cap]);
        if (r === 'cap') {
          this.log('warn', 'hub.settle.timeout', { inflight: this.inflight.size });
          return;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  stats(): { ponds: number; sockets: number; sessions: number; humans: number; pendingResults: number } {
    let humans = 0;
    for (const e of this.ponds.values()) humans += e.pond.humanCount();
    return { ponds: this.ponds.size, sockets: this.conns.size, sessions: this.sessions.size, humans, pendingResults: this.pending.length };
  }

  /** How full this instance is, 0..1 per resource, for load-aware routing. */
  utilization(): Record<string, number> {
    return { sockets: this.conns.size / this.maxSockets, ponds: this.ponds.size / MAX_PONDS };
  }

  // ---- placing a socket ----

  /** False when there is no room for a new session. */
  private place(conn: Conn, meta: ConnectMeta, wake: string | null): boolean {
    let moved = false;
    if (meta.seatToken !== null) {
      const s = this.tokens.get(meta.seatToken);
      const entry = s === undefined ? undefined : this.ponds.get(s.pondId);
      if (s !== undefined && entry !== undefined && s.visitorId === meta.visitorId && entry.pond.hasSession(s.id)) {
        const old = s.conn;
        s.conn = conn;
        conn.session = s;
        // The old socket's close no longer touches the seat: it belongs to this connection now.
        if (old !== null) this.safeClose(old.ws, CLOSE_REPLACED, 'Replaced by a newer connection');
        const { dropsInAtT } = entry.pond.join(this.joinerOf(s));
        this.log('info', 'socket.connect', { session: s.id, pond: entry.pond.id, reclaimed: true, sockets: this.conns.size });
        this.welcome(conn, s, entry, wake, false, dropsInAtT);
        return true;
      }
      moved = true;
    }

    const choice = assignPond(
      [...this.ponds.values()].map((e) => ({ id: e.pond.id, humans: e.pond.humanCount(), free: e.pond.freeSeats() })),
    );
    if (choice === 'full') return false;
    let entry = choice === 'new' ? this.createPond() : this.ponds.get(choice);
    if (entry === undefined) return false;
    const s: Session = {
      id: this.newId(),
      token: this.newId(),
      visitorId: meta.visitorId,
      tzOffsetMin: meta.tzOffsetMin,
      country: meta.country,
      name: this.nameFor(entry),
      pondId: entry.pond.id,
      conn,
      initials: null,
    };
    let joined: { dropsInAtT: number };
    try {
      joined = entry.pond.join(this.joinerOf(s));
    } catch (err) {
      this.log('warn', 'hub.join.failed', { pond: entry.pond.id, err: String(err) });
      if (choice === 'new' || this.ponds.size >= MAX_PONDS) return false;
      entry = this.createPond();
      s.pondId = entry.pond.id;
      s.name = this.nameFor(entry);
      joined = entry.pond.join(this.joinerOf(s));
    }
    conn.session = s;
    this.sessions.set(s.id, s);
    this.tokens.set(s.token, s);
    entry.sessions.add(s.id);
    this.log('info', 'socket.connect', { session: s.id, pond: entry.pond.id, reclaimed: false, moved, sockets: this.conns.size });
    this.welcome(conn, s, entry, wake, moved, joined.dropsInAtT);
    return true;
  }

  private welcome(conn: Conn, s: Session, entry: PondEntry, wake: string | null, moved: boolean, dropsInAtT: number): void {
    this.send(conn, { t: 'hello', sessionId: s.id, seatToken: s.token, pondId: entry.pond.id, layoutId: entry.pond.layout.id, wake, moved });
    const wait = dropsInAtT - entry.pond.serverT;
    if (wait > 1e-6) this.send(conn, { t: 'joining', atServerT: dropsInAtT, inSec: wait });
    this.sendRoster(conn, entry.pond, s.id);
  }

  private joinerOf(s: Session): Joiner {
    return { sessionId: s.id, visitorId: s.visitorId, name: s.name, tzOffsetMin: s.tzOffsetMin, country: s.country };
  }

  private createPond(): PondEntry {
    const id = `p${++this.pondSeq}`;
    const layout = LAYOUTS[Math.floor(this.deps.rng() * LAYOUTS.length)] ?? LAYOUTS[0];
    if (layout === undefined) throw new Error('no layouts');
    const pond = new Pond(id, layout, {
      source: this.deps.pool,
      rng: this.deps.rng,
      now: this.deps.now,
      onSetEnd: (r) => this.onSetEnd(id, r),
      log: this.log,
    });
    const entry: PondEntry = { pond, sessions: new Set(), loopMark: loopMark(pond) };
    this.ponds.set(id, entry);
    this.log('info', 'pond.create', { pond: id, layout: layout.id, ponds: this.ponds.size });
    this.ensureClock();
    return entry;
  }

  /** A name nobody in the pond has, drawn from the same pool as the bots' names. */
  private nameFor(entry: PondEntry): string {
    const used = new Set<string>();
    for (const sid of entry.sessions) {
      const s = this.sessions.get(sid);
      if (s !== undefined) used.add(s.name.toLowerCase());
    }
    const viewer = [...entry.sessions].find((sid) => entry.pond.hasSession(sid));
    if (viewer !== undefined) for (const r of entry.pond.rosterFor(viewer)) used.add(r.name.toLowerCase());
    const free = NAMES.filter((n) => !used.has(n.toLowerCase()));
    return free[Math.floor(this.deps.rng() * free.length)] ?? 'Skater';
  }

  private refuse(ws: HubSocket): void {
    try {
      ws.send(JSON.stringify({ t: 'full' } satisfies ServerMessage));
    } catch {
      // The socket is already going away.
    }
    this.safeClose(ws, CLOSE_TRY_LATER, 'Full');
  }

  // ---- socket events ----

  private onMessage(conn: Conn, data: string | Uint8Array): void {
    const s = conn.session;
    if (s === null || !conn.open || this.stopping) return;
    if (messageBytes(data) > MAX_MESSAGE_BYTES) return;
    const entry = this.ponds.get(s.pondId);
    if (entry === undefined) return;
    const now = this.deps.now();
    try {
      if (typeof data !== 'string') {
        const input = decodeInput(data);
        if (input === null || !takeToken(conn.inputs, now, INPUTS_PER_SEC)) return;
        entry.pond.input(s.id, input);
        return;
      }
      if (!takeToken(conn.controls, now, CONTROLS_PER_SEC)) return;
      const msg = parseClientControl(data);
      if (msg === null) return;
      if (msg.t === 'resync') {
        entry.pond.resync(s.id);
        conn.rosterSent = '';
      } else if (msg.t === 'mimeSeen') {
        entry.pond.noteMimeSeen(s.id, msg.bodyId);
      } else {
        this.setInitials(s, msg.value);
      }
    } catch (err) {
      this.log('error', 'hub.message.failed', { session: s.id, err: String(err) });
    }
  }

  /** Valid initials go on this visitor's recordings still waiting to be saved, and on later sets in this session. */
  private setInitials(s: Session, value: string): void {
    const initials = validInitials(value);
    if (initials === null) return;
    s.initials = initials;
    for (const p of this.pending) {
      for (const rec of p.result.recordings) if (rec.visitorId === s.visitorId) rec.initials = initials;
    }
  }

  private onClose(conn: Conn): void {
    if (!this.conns.delete(conn)) return;
    conn.open = false;
    const s = conn.session;
    if (s !== null && s.conn === conn) {
      s.conn = null;
      // The pond holds the seat for SEAT_HOLD_SEC; housekeeping forgets the session once it lets go.
      if (!this.stopping) this.ponds.get(s.pondId)?.pond.leave(s.id);
    }
    this.log('info', 'socket.close', { session: s?.id ?? null, pond: s?.pondId ?? null, sockets: this.conns.size });
    if (this.conns.size === 0 && !this.stopping) this.background(writeLastActivity(this.deps.kv, this.deps.now(), this.log));
  }

  // ---- per tick ----

  private flushPond(entry: PondEntry): void {
    const pond = entry.pond;
    const events = pond.drainEvents();
    const reveals = pond.pendingReveals();
    const mark = loopMark(pond);
    const loopStarted = mark !== entry.loopMark && pond.phase === 'loop';
    entry.loopMark = mark;
    const eventsMsg = events.length > 0 ? JSON.stringify({ t: 'events', events } satisfies ServerMessage) : null;
    for (const sid of entry.sessions) {
      const conn = this.sessions.get(sid)?.conn;
      if (conn == null || !conn.open) continue;
      // Every loop start carries a roster, so a client that missed one is set right each loop.
      if (loopStarted) conn.rosterSent = '';
      this.sendRoster(conn, pond, sid);
      if (eventsMsg !== null) this.sendRaw(conn, eventsMsg);
      for (const r of reveals) if (r.sessionId === sid) this.send(conn, { t: 'reveal', info: r.info });
      // A client this far behind gets no new snapshot; unsent ice changes wait for the next one.
      if ((conn.ws.bufferedAmount ?? 0) > SEND_BACKLOG_BYTES) continue;
      this.sendRaw(conn, encodeSnapshot(pond.snapshotFor(sid)));
    }
  }

  private sendRoster(conn: Conn, pond: Pond, sessionId: string): void {
    const msg = JSON.stringify({
      t: 'roster',
      layoutId: pond.layout.id,
      score: pond.scoreFor(sessionId),
      seats: pond.rosterFor(sessionId),
    } satisfies ServerMessage);
    if (msg === conn.rosterSent) return;
    conn.rosterSent = msg;
    this.sendRaw(conn, msg);
  }

  /** Called by a pond when a set ends (synchronously, inside its tick or join). */
  private onSetEnd(pondId: string, result: SetResult): void {
    // Copies, so initials can be attached without touching the pond's own runs.
    const saved: SetResult = { ...result, recordings: result.recordings.map((r) => ({ ...r })) };
    this.log('info', 'set.end', {
      pond: pondId,
      layout: result.layoutId,
      humans: result.perHuman.length,
      recordings: result.recordings.length,
      strangers: result.strangerOutcomes.length,
      closing: this.stopping,
    });
    if (this.stopping) {
      this.flushSave({ result: saved, dueAt: 0 });
      return;
    }
    if (this.failingPond === pondId) {
      this.pending.push({ result: saved, dueAt: this.deps.now() + INITIALS_WINDOW_MS });
      return;
    }
    for (const line of result.perHuman) {
      const conn = this.sessions.get(line.sessionId)?.conn;
      if (conn == null) continue;
      this.send(conn, {
        t: 'setEnd',
        result: {
          delivered: line.delivered,
          bestSelf: line.bestSelf,
          worstSelf: line.worstSelf,
          selfDrowned: line.selfDrowned,
          selves: line.selves,
          recorded: result.recordings.some((r) => r.visitorId === line.visitorId),
        },
      });
      if (!conn.seenMarked) {
        conn.seenMarked = true;
        this.background(this.deps.pool.markSeen(line.visitorId));
      }
    }
    // The next set picks strangers synchronously from the cache; refresh it off the tick path.
    this.prewarm();
    this.pending.push({ result: saved, dueAt: this.deps.now() + INITIALS_WINDOW_MS });
  }

  /** Hands one set result to the pool. Each result passes through here exactly once. */
  private flushSave(p: PendingSave): void {
    for (const rec of p.result.recordings) {
      if (rec.initials !== null) continue;
      for (const s of this.sessions.values()) {
        if (s.visitorId === rec.visitorId && s.initials !== null) {
          rec.initials = s.initials;
          break;
        }
      }
    }
    this.background(this.deps.pool.recordOutcomes(p.result));
  }

  private housekeep(): void {
    const now = this.deps.now();
    if (this.conns.size > 0 && now - this.lastHeartbeatAt >= HEARTBEAT_MS) {
      this.lastHeartbeatAt = now;
      this.background(writeLastActivity(this.deps.kv, now, this.log));
    }
    const due = this.pending.filter((p) => p.dueAt <= now);
    if (due.length > 0) {
      this.pending = this.pending.filter((p) => p.dueAt > now);
      for (const p of due) this.flushSave(p);
    }
    for (const s of [...this.sessions.values()]) {
      if (s.conn !== null || this.ponds.get(s.pondId)?.pond.hasSession(s.id)) continue;
      this.forget(s);
    }
    for (const [id, entry] of [...this.ponds]) {
      if (entry.pond.isIdle && entry.pond.humanCount() === 0) this.dropPond(id, 'empty');
    }
    if (this.ponds.size === 0 && this.pending.length === 0 && this.stopClock !== null) {
      this.stopClock();
      this.stopClock = null;
      this.log('info', 'loop.stop', {});
    }
  }

  private forget(s: Session): void {
    this.sessions.delete(s.id);
    this.tokens.delete(s.token);
    this.ponds.get(s.pondId)?.sessions.delete(s.id);
  }

  private dropPond(id: string, why: string): void {
    const entry = this.ponds.get(id);
    if (entry === undefined) return;
    this.ponds.delete(id);
    for (const sid of entry.sessions) {
      const s = this.sessions.get(sid);
      if (s !== undefined) this.forget(s);
    }
    this.log('info', 'pond.drop', { pond: id, why, ponds: this.ponds.size });
  }

  /**
   * A pond threw: its state is suspect, so it is dropped and its players reconnect to a fresh one.
   * Its set is reported first if the pond still can, so completed-loop recordings are saved.
   */
  private failPond(id: string, err: unknown): void {
    this.log('error', 'pond.failed', { pond: id, err: String(err), stack: err instanceof Error ? err.stack : undefined });
    const entry = this.ponds.get(id);
    if (entry === undefined) return;
    this.failingPond = id;
    try {
      entry.pond.closeSet();
    } catch (closeErr) {
      this.log('error', 'pond.closeSet.failed', { pond: id, err: String(closeErr) });
    } finally {
      this.failingPond = null;
    }
    const conns = [...entry.sessions].flatMap((sid) => {
      const c = this.sessions.get(sid)?.conn;
      return c == null ? [] : [c];
    });
    this.dropPond(id, 'failed');
    for (const c of conns) this.safeClose(c.ws, CLOSE_INTERNAL, 'Pond failed');
  }

  private ensureClock(): void {
    if (this.stopClock !== null || this.stopping) return;
    const start = this.deps.startClock ?? startFixedClock;
    this.stopClock = start((dt) => this.tick(dt));
    this.log('info', 'loop.start', {});
  }

  // ---- plumbing ----

  private send(conn: Conn, msg: ServerMessage): void {
    this.sendRaw(conn, JSON.stringify(msg));
  }

  private sendRaw(conn: Conn, data: string | Uint8Array): void {
    if (!conn.open) return;
    try {
      conn.ws.send(data);
    } catch {
      // The socket is going away; its close event cleans up.
    }
  }

  private safeClose(ws: HubSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** Background work: tracked for shutdown, kept alive on the platform, and never rejects. */
  private background(work: Promise<unknown>): void {
    const tracked: Promise<void> = work.then(
      () => undefined,
      (err: unknown) => this.log('warn', 'hub.background.failed', { err: String(err) }),
    );
    this.inflight.add(tracked);
    void tracked.finally(() => this.inflight.delete(tracked));
    try {
      this.deps.keepAlive?.(tracked);
    } catch (err) {
      this.log('warn', 'hub.keepAlive.failed', { err: String(err) });
    }
  }
}

import { MSG_SNAPSHOT, decodeSnapshot, encodeInput } from '../shared/codec.ts';
import type { PondSnapshot } from '../shared/codec.ts';
import { CLOSE_REPLACED, CLOSE_RESTART, CLOSE_TRY_LATER, connectQuery } from '../shared/protocol.ts';
import type { ClientControl, ServerMessage } from '../shared/protocol.ts';
import type { Input } from '../shared/types.ts';

/*
 * The pond socket: connects with the visitor id, time zone and stored seat token, decodes what
 * arrives, and reconnects by the close code:
 *   1012 (server restarting): at once, if that socket had been placed; else as below.
 *   4000 (replaced by another tab): never.
 *   1013 (full): after 10 s.
 *   anything else: backoff 0.5, 1, 2, 4 s, capped at 4 s, reset by the next hello.
 * After a reconnect the client asks for a resync (sent after hello: the server ignores messages
 * from a socket it has not placed yet). No DOM here; the WebSocket class and storage are injected.
 *
 * Two closes are the client's own, with 1000 and no automatic reconnect:
 *   - A tab hidden for HIDDEN_PAUSE_MS lets go of the pond (so a forgotten tab does not keep the
 *     instance awake), and connects again, with its seat token, when it is shown.
 *   - The platform cuts sockets at 30 minutes. A socket older than RENEW_AFTER_MS is replaced at
 *     the next set end, during results, where nothing is in play; the seat token keeps the seat.
 */

const BACKOFF_MS = [500, 1000, 2000, 4000] as const;
const FULL_RETRY_MS = 10_000;
const OPEN = 1;
const NORMAL_CLOSE = 1000;
export const HIDDEN_PAUSE_MS = 2 * 60_000;
export const RENEW_AFTER_MS = 25 * 60_000;

export type NetStatus =
  | { kind: 'connecting' }
  | { kind: 'open' }
  | { kind: 'retrying'; inMs: number; code: number }
  | { kind: 'full'; inMs: number }
  | { kind: 'replaced' }
  /** Let go of the pond while the tab is hidden; it connects again when shown. */
  | { kind: 'paused' };

export interface NetHandlers {
  onSnapshot(s: PondSnapshot, recvMs: number): void;
  onMessage(m: ServerMessage): void;
  onStatus(s: NetStatus): void;
}

export interface TokenStore {
  get(): string | null;
  set(v: string): void;
}

export interface NetDeps {
  visitorId: string;
  /** Minutes east of UTC. */
  tzOffsetMin: number;
  seat: TokenStore;
  WebSocketImpl?: typeof WebSocket;
  /** Clock for recvMs; the same clock the caller samples with. */
  now(): number;
}

export interface NetLink {
  send(i: Input): void;
  control(c: ClientControl): void;
  close(): void;
  /** The page was hidden or shown (document.visibilityState). */
  setHidden(hidden: boolean): void;
}

function parseServerMessage(text: string): ServerMessage | null {
  try {
    const m = JSON.parse(text) as unknown;
    return typeof m === 'object' && m !== null && typeof (m as { t?: unknown }).t === 'string' ? (m as ServerMessage) : null;
  } catch {
    return null;
  }
}

/** url is the socket endpoint without a query, e.g. wss://host/ws. */
export function connect(url: string, handlers: NetHandlers, deps: NetDeps): NetLink {
  const WS = deps.WebSocketImpl ?? WebSocket;
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let paused = false;
  let backoff = 0;
  let everPlaced = false;
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (ms: number): void => {
    timer = setTimeout(() => {
      timer = null;
      open();
    }, ms);
  };

  const cancelRetry = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  /** Closes the current socket with 1000; its close event is then ignored. */
  const letGo = (): void => {
    const sock = ws;
    ws = null;
    try {
      sock?.close(NORMAL_CLOSE, 'bye');
    } catch {
      // Already closing.
    }
  };

  function open(): void {
    if (stopped || paused) return;
    handlers.onStatus({ kind: 'connecting' });
    const q = connectQuery({ visitorId: deps.visitorId, tzOffsetMin: deps.tzOffsetMin, seatToken: deps.seat.get() });
    const sock = new WS(`${url}${q}`);
    ws = sock;
    sock.binaryType = 'arraybuffer';
    let placed = false;
    const openedAt = deps.now();

    sock.onopen = () => handlers.onStatus({ kind: 'open' });
    sock.onmessage = (e: MessageEvent) => {
      if (ws !== sock) return;
      if (typeof e.data === 'string') {
        const m = parseServerMessage(e.data);
        if (m === null) return;
        if (m.t === 'hello') {
          placed = true;
          backoff = 0;
          deps.seat.set(m.seatToken);
          if (everPlaced) sock.send(JSON.stringify({ t: 'resync' } satisfies ClientControl));
          everPlaced = true;
        }
        handlers.onMessage(m);
        // Results are on screen and nothing is in play: renew a socket before the platform cuts it.
        if (m.t === 'setEnd' && placed && ws === sock && deps.now() - openedAt >= RENEW_AFTER_MS) {
          letGo();
          open();
        }
        return;
      }
      if (!(e.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(e.data);
      if (bytes[0] !== MSG_SNAPSHOT) return;
      let s: PondSnapshot;
      try {
        s = decodeSnapshot(bytes);
      } catch {
        return;
      }
      handlers.onSnapshot(s, deps.now());
    };
    sock.onclose = (e: CloseEvent) => {
      if (ws !== sock) return;
      ws = null;
      if (stopped) return;
      if (e.code === CLOSE_REPLACED) {
        stopped = true;
        handlers.onStatus({ kind: 'replaced' });
        return;
      }
      if (e.code === CLOSE_TRY_LATER) {
        handlers.onStatus({ kind: 'full', inMs: FULL_RETRY_MS });
        schedule(FULL_RETRY_MS);
        return;
      }
      // An unplaced socket closing with 1012 is an instance still going down: back off like any failure.
      const ms = e.code === CLOSE_RESTART && placed ? 0 : (BACKOFF_MS[Math.min(backoff++, BACKOFF_MS.length - 1)] as number);
      handlers.onStatus({ kind: 'retrying', inMs: ms, code: e.code });
      schedule(ms);
    };
  }

  const sendRaw = (data: string | Uint8Array): void => {
    if (ws === null || ws.readyState !== OPEN) return;
    try {
      ws.send(data as Uint8Array<ArrayBuffer>);
    } catch {
      // Closing; the close handler takes it from here.
    }
  };

  open();
  return {
    send: (i) => sendRaw(encodeInput(i)),
    control: (c) => sendRaw(JSON.stringify(c)),
    close: () => {
      stopped = true;
      cancelRetry();
      if (hiddenTimer !== null) clearTimeout(hiddenTimer);
      hiddenTimer = null;
      letGo();
    },
    setHidden: (hidden) => {
      if (hidden) {
        if (hiddenTimer !== null || paused || stopped) return;
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null;
          if (stopped) return;
          paused = true;
          cancelRetry();
          letGo();
          handlers.onStatus({ kind: 'paused' });
        }, HIDDEN_PAUSE_MS);
        return;
      }
      if (hiddenTimer !== null) clearTimeout(hiddenTimer);
      hiddenTimer = null;
      if (!paused) return;
      paused = false;
      backoff = 0;
      open();
    },
  };
}

/** Round trip from sending an input to the snapshot that acks it; the low end of the last samples. */
export class RttMeter {
  private readonly sentAt = new Map<number, number>();
  private samples: number[] = [];
  private lastAck = 0;
  private static readonly KEEP = 30;

  sent(seq: number, nowMs: number): void {
    this.sentAt.set(seq, nowMs);
    // Bounded even if acks stop.
    if (this.sentAt.size > 200) this.sentAt.delete(this.sentAt.keys().next().value as number);
  }

  acked(ackSeq: number, nowMs: number): void {
    if (ackSeq <= this.lastAck) return;
    this.lastAck = ackSeq;
    const at = this.sentAt.get(ackSeq);
    if (at !== undefined) {
      this.samples.push(nowMs - at);
      if (this.samples.length > RttMeter.KEEP) this.samples.shift();
    }
    for (const seq of this.sentAt.keys()) if (seq <= ackSeq) this.sentAt.delete(seq);
  }

  /**
   * The ack also waits for the next server step and snapshot (up to about 80 ms), so the minimum of
   * recent samples is the closest this gets to the network round trip. Null before any sample.
   */
  value(): number | null {
    return this.samples.length === 0 ? null : Math.min(...this.samples);
  }

  reset(): void {
    this.sentAt.clear();
    this.samples = [];
    this.lastAck = 0;
  }
}

type KeyValue = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * A string kept in browser storage, or in memory when storage is missing or throws (private mode,
 * blocked cookies). The storage accessor itself may throw, so it is a function.
 */
export function storedValue(storage: () => KeyValue | null, key: string): TokenStore {
  let memory: string | null = null;
  return {
    get: () => {
      if (memory !== null) return memory;
      try {
        memory = storage()?.getItem(key) ?? null;
      } catch {
        memory = null;
      }
      return memory;
    },
    set: (v) => {
      memory = v;
      try {
        storage()?.setItem(key, v);
      } catch {
        // Memory keeps it for this page.
      }
    },
  };
}

/** Like storedValue, but makes and stores a value the first time there is none. */
export function persistentId(storage: () => KeyValue | null, key: string, make: () => string): { get(): string; set(v: string): void } {
  const store = storedValue(storage, key);
  return {
    get: () => {
      const v = store.get();
      if (v !== null) return v;
      const fresh = make();
      store.set(fresh);
      return fresh;
    },
    set: store.set,
  };
}

/** 22 url-safe characters from 16 random bytes; matches the server's visitor id rule. */
export function makeVisitorId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

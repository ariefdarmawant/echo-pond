import type { PondSnapshotBody } from './codec.ts';
import type { PondEvent } from './types.ts';

/*
 * JSON control messages on the pond socket. Binary frames carry snapshots (server to client) and
 * inputs (client to server), see codec.ts; everything else is one JSON object with a `t` field.
 *
 * Connect: GET /ws?v=<visitorId>&tz=<minutes east of UTC>&seat=<seatToken or empty>
 */

/* WebSocket close codes the server uses and the client reacts to (see net.ts). */
/** Internal error (a pond failed): reconnect with backoff. */
export const CLOSE_INTERNAL = 1011;
/** Server restarting: reconnect at once with the seat token. */
export const CLOSE_RESTART = 1012;
/** Instance full: try again later. */
export const CLOSE_TRY_LATER = 1013;
/** Policy violation (bad visitor id). */
export const CLOSE_POLICY = 1008;
/** Replaced by a newer connection for the same seat (another tab): never reconnect. */
export const CLOSE_REPLACED = 4000;

/** Names by body for one viewer. Says nothing about whether a rival is a person, a recording or a bot. */
export interface RosterEntry {
  seat: number;
  bodyId: number;
  name: string;
  role: PondSnapshotBody['role'];
  /** For your own echoes only: the loop (1-based) whose run it replays. */
  loop?: number;
}

/**
 * What a rival seat really is, sent only in the reveal. Nothing here may ever claim a bot is a person.
 * bodyId is the seat's body when the entry was made; a later entry for the same seat replaces it
 * (the pond sends one when a seat changes hands after the reveal).
 */
export type RevealInfo =
  | { seat: number; bodyId: number; kind: 'recording'; createdAt: number; tzOffsetMin: number; country: string | null; initials: string | null }
  /** poolEmpty: the layout's recording pool was known to be empty when this bot took the seat. */
  | { seat: number; bodyId: number; kind: 'bot'; poolEmpty: boolean }
  | { seat: number; bodyId: number; kind: 'human' };

/** What the visitor's echoes did since the last visit (GET /api/afterlife). Every number is a real counter. */
export interface Afterlife {
  ponds: number;
  stolen: number;
  drowned: number;
  gold: { atLocalTime: string } | null;
}

/** One human's set result, ready for copy.results and copy.afterlifeLine. */
export interface SetEndSummary {
  delivered: number;
  /** 1-based loop number of the self that delivered most / least. */
  bestSelf: number;
  worstSelf: number;
  selfDrowned: number;
  /** How many loops of the set this human played (fewer than 3 for a late joiner). */
  selves: number;
  /** A run of this human's was kept for the pool, so the afterlife line is true. */
  recorded: boolean;
}

export type ServerMessage =
  /** wake: the wake line, or null when there is nothing true to say. moved: the seat token could not be honoured. */
  | { t: 'hello'; sessionId: string; seatToken: string; pondId: string; layoutId: string; wake: string | null; moved: boolean }
  /**
   * Sent before the first snapshot, at every loop start, and whenever it changes: the bodies, the
   * layout of the set being played, and this viewer's points banked this set (their echoes' included).
   */
  | { t: 'roster'; layoutId: string; score: number; seats: RosterEntry[] }
  | { t: 'events'; events: PondEvent[] }
  | { t: 'reveal'; info: RevealInfo[] }
  | { t: 'setEnd'; result: SetEndSummary }
  /** The newcomer spectates until atServerT (the snapshot serverT clock), inSec from now. */
  | { t: 'joining'; atServerT: number; inSec: number }
  /** The instance has no room; the socket closes with 1013 right after. */
  | { t: 'full' };

export type ClientControl = { t: 'resync' } | { t: 'mimeSeen'; bodyId: number } | { t: 'initials'; value: string };

/** A control message from the client, or null if it is not one we accept. Never throws. */
export function parseClientControl(text: string): ClientControl | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof j !== 'object' || j === null) return null;
  const o = j as Record<string, unknown>;
  if (o.t === 'resync') return { t: 'resync' };
  if (o.t === 'mimeSeen' && Number.isInteger(o.bodyId)) return { t: 'mimeSeen', bodyId: o.bodyId as number };
  if (o.t === 'initials' && typeof o.value === 'string') return { t: 'initials', value: o.value };
  return null;
}

export interface ConnectParams {
  visitorId: string;
  tzOffsetMin: number;
  seatToken: string | null;
}

const VISITOR_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SEAT_TOKEN = /^[A-Za-z0-9_-]{8,64}$/;
/** UTC-12 to UTC+14. */
const TZ_MIN = -720;
const TZ_MAX = 840;

/** Visitor ids end up in storage keys, so only a short safe alphabet is accepted. */
export function validVisitorId(v: unknown): v is string {
  return typeof v === 'string' && VISITOR_ID.test(v);
}

export function connectQuery(p: ConnectParams): string {
  const q = new URLSearchParams({ v: p.visitorId, tz: String(Math.round(p.tzOffsetMin)), seat: p.seatToken ?? '' });
  return `?${q.toString()}`;
}

/** Null when the visitor id is missing or malformed. A bad tz reads as UTC; a bad seat token as none. */
export function parseConnectParams(q: URLSearchParams): ConnectParams | null {
  const visitorId = q.get('v');
  if (!validVisitorId(visitorId)) return null;
  const tz = Number(q.get('tz'));
  const tzOffsetMin = Number.isInteger(tz) && tz >= TZ_MIN && tz <= TZ_MAX ? tz : 0;
  const seat = q.get('seat');
  return { visitorId, tzOffsetMin, seatToken: seat !== null && SEAT_TOKEN.test(seat) ? seat : null };
}

import { IceStage } from './ice.ts';
import type { Input, RecordedEvent, Recording } from './types.ts';

/*
 * Wire formats. Everything is little-endian and read/written through DataView.
 * Every binary message on the pond socket starts with a one-byte type tag.
 *
 * Snapshot (tag 1), server to client:
 *   tag u8 | serverT f64 | flags u8 (bits 0-1 phase, 2-3 loopIndex) | loopT f32 | ackSeq u32
 *   | bodyCount u8 | presentCount u8 | iceCount u16 | bodies | presents | ice changes
 *   body    (15 B): id u16, seat u8, flags u8 (bits 0-1 role, 2 gold, 3 alive), x u16, y u16 (quarter px),
 *                   vx i16, vy i16 (quarter px/s), stack u8, tugTarget i16 (-1 none)
 *   present  (7 B): id u16, x u16, y u16 (quarter px), state u8
 *   ice      (3 B): cell u16, stage u8
 * Names and roles-by-seat travel in a separate JSON roster message, not here.
 *
 * Input (tag 2), client to server, 9 bytes in total including the tag:
 *   tag u8 | seq u32 | ax i8 (x127) | ay i8 (x127) | grab u8 | reserved u8
 * decodeInput takes the whole message (tag included) and returns null unless it is exactly 9 bytes.
 *
 * Recording (stored in Blobs, no tag):
 *   createdAt f64 | tzOffsetMin i16 | frameValues u32 | eventCount u32 | 5 strings
 *   | frames (Int16 each) | events (8 B each: t f32, kind u8, presentId u16 or 0xFFFF, seat u8 or 0xFF)
 *   string: byteLength u16 (0xFFFF = null) then UTF-8 bytes; order id, layoutId, visitorId, country, initials.
 */

export const MSG_SNAPSHOT = 1;
export const MSG_INPUT = 2;
/** Largest client-to-server message the server accepts; anything bigger is dropped. */
export const MAX_MESSAGE_BYTES = 256;

const INPUT_BYTES = 9;
const SNAPSHOT_HEADER_BYTES = 22;
const BODY_BYTES = 15;
const PRESENT_BYTES = 7;
const ICE_BYTES = 3;
const EVENT_BYTES = 8;
const NULL_LEN = 0xffff;
const NO_PRESENT = 0xffff;
const NO_SEAT = 0xff;
/** Quarter-pixel resolution for positions and velocities. */
const Q = 4;

const PHASES = ['loop', 'rewind', 'results'] as const;
const ROLES = ['you', 'self-echo', 'rival'] as const;
const PRESENT_STATES = ['falling', 'ice', 'carried', 'banked'] as const;
const EVENT_KINDS = ['scoop', 'grab', 'release', 'deliver'] as const;

export interface PondSnapshotBody {
  id: number;
  seat: number;
  role: (typeof ROLES)[number];
  x: number;
  y: number;
  vx: number;
  vy: number;
  stack: number;
  gold: boolean;
  alive: boolean;
  /** Id of the body being tugged, or -1. */
  tugTarget: number;
}

export interface PondSnapshotPresent {
  id: number;
  x: number;
  y: number;
  state: (typeof PRESENT_STATES)[number];
}

export interface PondSnapshot {
  serverT: number;
  phase: (typeof PHASES)[number];
  loopIndex: 0 | 1 | 2;
  loopT: number;
  ackSeq: number;
  bodies: PondSnapshotBody[];
  presents: PondSnapshotPresent[];
  iceChanges: { cell: number; stage: IceStage }[];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function indexOrThrow<T extends readonly string[]>(list: T, i: number, what: string): T[number] {
  const v = list[i];
  if (v === undefined) throw new RangeError(`codec: bad ${what} index ${i}`);
  return v;
}

function indexOfOrThrow(list: readonly string[], v: string, what: string): number {
  const i = list.indexOf(v);
  if (i < 0) throw new RangeError(`codec: unknown ${what} "${v}"`);
  return i;
}

const packPos = (v: number): number => clamp(Math.round(v * Q), 0, 0xffff);
const packVel = (v: number): number => clamp(Math.round(v * Q), -0x8000, 0x7fff);

export function encodeSnapshot(s: PondSnapshot): Uint8Array {
  const size =
    SNAPSHOT_HEADER_BYTES +
    s.bodies.length * BODY_BYTES +
    s.presents.length * PRESENT_BYTES +
    s.iceChanges.length * ICE_BYTES;
  if (s.bodies.length > 0xff || s.presents.length > 0xff || s.iceChanges.length > 0xffff) {
    throw new RangeError('codec: snapshot has too many entries');
  }
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  let o = 0;
  v.setUint8(o, MSG_SNAPSHOT);
  o += 1;
  v.setFloat64(o, s.serverT, true);
  o += 8;
  v.setUint8(o, indexOfOrThrow(PHASES, s.phase, 'phase') | (s.loopIndex << 2));
  o += 1;
  v.setFloat32(o, s.loopT, true);
  o += 4;
  v.setUint32(o, s.ackSeq, true);
  o += 4;
  v.setUint8(o, s.bodies.length);
  o += 1;
  v.setUint8(o, s.presents.length);
  o += 1;
  v.setUint16(o, s.iceChanges.length, true);
  o += 2;
  for (const b of s.bodies) {
    v.setUint16(o, b.id, true);
    v.setUint8(o + 2, b.seat);
    v.setUint8(o + 3, indexOfOrThrow(ROLES, b.role, 'role') | (b.gold ? 4 : 0) | (b.alive ? 8 : 0));
    v.setUint16(o + 4, packPos(b.x), true);
    v.setUint16(o + 6, packPos(b.y), true);
    v.setInt16(o + 8, packVel(b.vx), true);
    v.setInt16(o + 10, packVel(b.vy), true);
    v.setUint8(o + 12, clamp(b.stack, 0, 0xff));
    v.setInt16(o + 13, b.tugTarget, true);
    o += BODY_BYTES;
  }
  for (const p of s.presents) {
    v.setUint16(o, p.id, true);
    v.setUint16(o + 2, packPos(p.x), true);
    v.setUint16(o + 4, packPos(p.y), true);
    v.setUint8(o + 6, indexOfOrThrow(PRESENT_STATES, p.state, 'present state'));
    o += PRESENT_BYTES;
  }
  for (const c of s.iceChanges) {
    v.setUint16(o, c.cell, true);
    v.setUint8(o + 2, c.stage);
    o += ICE_BYTES;
  }
  return out;
}

/** Throws RangeError on a malformed or truncated buffer. */
export function decodeSnapshot(buf: Uint8Array): PondSnapshot {
  if (buf.byteLength < SNAPSHOT_HEADER_BYTES) throw new RangeError('codec: snapshot too short');
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (v.getUint8(0) !== MSG_SNAPSHOT) throw new RangeError('codec: not a snapshot');
  const serverT = v.getFloat64(1, true);
  const flags = v.getUint8(9);
  const loopIndex = (flags >> 2) & 3;
  if (loopIndex > 2) throw new RangeError(`codec: bad loopIndex ${loopIndex}`);
  const loopT = v.getFloat32(10, true);
  const ackSeq = v.getUint32(14, true);
  const nBodies = v.getUint8(18);
  const nPresents = v.getUint8(19);
  const nIce = v.getUint16(20, true);
  const expected =
    SNAPSHOT_HEADER_BYTES + nBodies * BODY_BYTES + nPresents * PRESENT_BYTES + nIce * ICE_BYTES;
  if (buf.byteLength !== expected) throw new RangeError('codec: snapshot length mismatch');

  let o = SNAPSHOT_HEADER_BYTES;
  const bodies: PondSnapshotBody[] = [];
  for (let i = 0; i < nBodies; i++) {
    const bf = v.getUint8(o + 3);
    bodies.push({
      id: v.getUint16(o, true),
      seat: v.getUint8(o + 2),
      role: indexOrThrow(ROLES, bf & 3, 'role'),
      x: v.getUint16(o + 4, true) / Q,
      y: v.getUint16(o + 6, true) / Q,
      vx: v.getInt16(o + 8, true) / Q,
      vy: v.getInt16(o + 10, true) / Q,
      stack: v.getUint8(o + 12),
      gold: (bf & 4) !== 0,
      alive: (bf & 8) !== 0,
      tugTarget: v.getInt16(o + 13, true),
    });
    o += BODY_BYTES;
  }
  const presents: PondSnapshotPresent[] = [];
  for (let i = 0; i < nPresents; i++) {
    presents.push({
      id: v.getUint16(o, true),
      x: v.getUint16(o + 2, true) / Q,
      y: v.getUint16(o + 4, true) / Q,
      state: indexOrThrow(PRESENT_STATES, v.getUint8(o + 6), 'present state'),
    });
    o += PRESENT_BYTES;
  }
  const iceChanges: { cell: number; stage: IceStage }[] = [];
  for (let i = 0; i < nIce; i++) {
    const stage = v.getUint8(o + 2);
    if (stage > IceStage.Hole) throw new RangeError(`codec: bad ice stage ${stage}`);
    iceChanges.push({ cell: v.getUint16(o, true), stage: stage as IceStage });
    o += ICE_BYTES;
  }
  return {
    serverT,
    phase: indexOrThrow(PHASES, flags & 3, 'phase'),
    loopIndex: loopIndex as 0 | 1 | 2,
    loopT,
    ackSeq,
    bodies,
    presents,
    iceChanges,
  };
}

const axisByte = (v: number): number => Math.round(clamp(Number.isNaN(v) ? 0 : v, -1, 1) * 127);

/** A steering axis as the wire carries it: clamped to [-1, 1] in 127ths, NaN as 0. */
export function quantizeAxis(v: number): number {
  return axisByte(v) / 127;
}

export function encodeInput(i: Input): Uint8Array {
  const out = new Uint8Array(INPUT_BYTES);
  const v = new DataView(out.buffer);
  v.setUint8(0, MSG_INPUT);
  v.setUint32(1, i.seq >>> 0, true);
  v.setInt8(5, axisByte(i.ax));
  v.setInt8(6, axisByte(i.ay));
  v.setUint8(7, i.grab ? 1 : 0);
  return out;
}

/** Decodes a whole client message (tag included). Null unless it is exactly 9 bytes with the input tag. */
export function decodeInput(buf: Uint8Array): Input | null {
  if (buf.byteLength !== INPUT_BYTES) return null;
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (v.getUint8(0) !== MSG_INPUT) return null;
  return {
    seq: v.getUint32(1, true),
    // -128 would decode below -1, so clamp.
    ax: clamp(v.getInt8(5) / 127, -1, 1),
    ay: clamp(v.getInt8(6) / 127, -1, 1),
    grab: v.getUint8(7) !== 0,
  };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeRecording(r: Recording): Uint8Array {
  const strings = [r.id, r.layoutId, r.visitorId, r.country, r.initials].map((s) =>
    s === null ? null : textEncoder.encode(s),
  );
  for (const s of strings) {
    if (s !== null && s.byteLength >= NULL_LEN) throw new RangeError('codec: recording string too long');
  }
  const stringBytes = strings.reduce((n, s) => n + 2 + (s?.byteLength ?? 0), 0);
  const headerBytes = 8 + 2 + 4 + 4;
  const out = new Uint8Array(headerBytes + stringBytes + r.frames.length * 2 + r.events.length * EVENT_BYTES);
  const v = new DataView(out.buffer);
  let o = 0;
  v.setFloat64(o, r.createdAt, true);
  v.setInt16(o + 8, r.tzOffsetMin, true);
  v.setUint32(o + 10, r.frames.length, true);
  v.setUint32(o + 14, r.events.length, true);
  o += headerBytes;
  for (const s of strings) {
    if (s === null) {
      v.setUint16(o, NULL_LEN, true);
      o += 2;
    } else {
      v.setUint16(o, s.byteLength, true);
      out.set(s, o + 2);
      o += 2 + s.byteLength;
    }
  }
  for (let i = 0; i < r.frames.length; i++) {
    v.setInt16(o, r.frames[i] as number, true);
    o += 2;
  }
  for (const e of r.events) {
    v.setFloat32(o, e.t, true);
    v.setUint8(o + 4, indexOfOrThrow(EVENT_KINDS, e.kind, 'event kind'));
    v.setUint16(o + 5, e.presentId ?? NO_PRESENT, true);
    v.setUint8(o + 7, e.seat ?? NO_SEAT);
    o += EVENT_BYTES;
  }
  return out;
}

/** Throws RangeError on a malformed or truncated buffer. */
export function decodeRecording(buf: Uint8Array): Recording {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerBytes = 18;
  if (buf.byteLength < headerBytes) throw new RangeError('codec: recording too short');
  const createdAt = v.getFloat64(0, true);
  const tzOffsetMin = v.getInt16(8, true);
  const nFrameValues = v.getUint32(10, true);
  const nEvents = v.getUint32(14, true);
  let o = headerBytes;
  const strings: (string | null)[] = [];
  for (let i = 0; i < 5; i++) {
    if (o + 2 > buf.byteLength) throw new RangeError('codec: recording truncated');
    const len = v.getUint16(o, true);
    o += 2;
    if (len === NULL_LEN) {
      strings.push(null);
      continue;
    }
    if (o + len > buf.byteLength) throw new RangeError('codec: recording truncated');
    strings.push(textDecoder.decode(buf.subarray(o, o + len)));
    o += len;
  }
  if (o + nFrameValues * 2 + nEvents * EVENT_BYTES !== buf.byteLength) {
    throw new RangeError('codec: recording length mismatch');
  }
  const frames = new Int16Array(nFrameValues);
  for (let i = 0; i < nFrameValues; i++) {
    frames[i] = v.getInt16(o, true);
    o += 2;
  }
  const events: RecordedEvent[] = [];
  for (let i = 0; i < nEvents; i++) {
    const presentId = v.getUint16(o + 5, true);
    const seat = v.getUint8(o + 7);
    const e: RecordedEvent = {
      t: v.getFloat32(o, true),
      kind: indexOrThrow(EVENT_KINDS, v.getUint8(o + 4), 'event kind'),
    };
    if (presentId !== NO_PRESENT) e.presentId = presentId;
    if (seat !== NO_SEAT) e.seat = seat;
    events.push(e);
    o += EVENT_BYTES;
  }
  const [id, layoutId, visitorId, country, initials] = strings;
  if (id === null || layoutId === null || visitorId === null) {
    throw new RangeError('codec: recording missing required string');
  }
  return {
    id: id as string,
    layoutId: layoutId as string,
    visitorId: visitorId as string,
    createdAt,
    tzOffsetMin,
    country: country ?? null,
    initials: initials ?? null,
    frames,
    events,
  };
}

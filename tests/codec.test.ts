import { describe, expect, it } from 'vitest';
import {
  MAX_MESSAGE_BYTES,
  MSG_INPUT,
  MSG_SNAPSHOT,
  decodeInput,
  decodeRecording,
  decodeSnapshot,
  encodeInput,
  encodeRecording,
  encodeSnapshot,
  quantizeAxis,
  type PondSnapshot,
} from '../src/shared/codec.ts';
import { IceStage } from '../src/shared/ice.ts';
import type { Recording } from '../src/shared/types.ts';

const roles = ['you', 'self-echo', 'rival'] as const;
const states = ['falling', 'ice', 'carried', 'banked'] as const;

function makeSnapshot(bodies: number, presents: number): PondSnapshot {
  return {
    serverT: 12345.678901,
    phase: 'rewind',
    loopIndex: 2,
    loopT: 17.25,
    ackSeq: 4_000_000_001,
    bodies: Array.from({ length: bodies }, (_, i) => ({
      id: 1000 + i * 37,
      seat: i,
      role: roles[i % 3] as 'you' | 'self-echo' | 'rival',
      x: 13.37 + i * 71.13,
      y: 5.61 + i * 40.77,
      vx: i % 2 === 0 ? 120.3 : -240,
      vy: i % 2 === 0 ? -57.9 : 0.2,
      stack: i * 3,
      gold: i % 2 === 1,
      alive: i !== 3,
      tugTarget: i === 2 ? 1037 : -1,
    })),
    presents: Array.from({ length: presents }, (_, i) => ({
      id: 60000 + i,
      x: 1 + i * 35.31,
      y: 383.9 - i * 20.2,
      state: states[i % 4] as (typeof states)[number],
    })),
    iceChanges: [
      { cell: 0, stage: IceStage.Hairline },
      { cell: 959, stage: IceStage.Hole },
      { cell: 412, stage: IceStage.Sagging },
    ],
  };
}

describe('snapshot codec', () => {
  it('snapshot round trip', () => {
    const s = makeSnapshot(8, 18);
    const buf = encodeSnapshot(s);
    expect(buf[0]).toBe(MSG_SNAPSHOT);
    const d = decodeSnapshot(buf);
    expect(d.serverT).toBe(s.serverT);
    expect(d.phase).toBe(s.phase);
    expect(d.loopIndex).toBe(s.loopIndex);
    expect(d.loopT).toBe(s.loopT);
    expect(d.ackSeq).toBe(s.ackSeq);
    expect(d.iceChanges).toEqual(s.iceChanges);
    expect(d.bodies).toHaveLength(s.bodies.length);
    s.bodies.forEach((b, i) => {
      const o = d.bodies[i]!;
      expect(Math.abs(o.x - b.x)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(o.y - b.y)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(o.vx - b.vx)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(o.vy - b.vy)).toBeLessThanOrEqual(0.5);
      expect({ ...o, x: 0, y: 0, vx: 0, vy: 0 }).toEqual({ ...b, x: 0, y: 0, vx: 0, vy: 0 });
    });
    s.presents.forEach((p, i) => {
      const o = d.presents[i]!;
      expect(Math.abs(o.x - p.x)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(o.y - p.y)).toBeLessThanOrEqual(0.5);
      expect(o.id).toBe(p.id);
      expect(o.state).toBe(p.state);
    });
  });

  it('round trips every phase and loop index, and an empty snapshot', () => {
    for (const phase of ['loop', 'rewind', 'results'] as const) {
      for (const loopIndex of [0, 1, 2] as const) {
        const s = { ...makeSnapshot(0, 0), phase, loopIndex, iceChanges: [] };
        const d = decodeSnapshot(encodeSnapshot(s));
        expect(d).toEqual(s);
      }
    }
  });

  it('clamps out-of-range positions and velocities instead of wrapping', () => {
    const s = makeSnapshot(1, 0);
    s.bodies[0] = { ...s.bodies[0]!, x: -50, y: 9999, vx: 9999, vy: -9999 };
    const o = decodeSnapshot(encodeSnapshot(s)).bodies[0]!;
    expect(o.x).toBe(0);
    expect(o.y).toBeGreaterThan(600);
    expect(o.vx).toBeGreaterThan(0);
    expect(o.vy).toBeLessThan(0);
  });

  it('a snapshot with 8 bodies and 18 presents is under 400 bytes', () => {
    expect(encodeSnapshot(makeSnapshot(8, 18)).byteLength).toBeLessThan(400);
  });

  it('rejects a truncated snapshot or the wrong tag', () => {
    const buf = encodeSnapshot(makeSnapshot(2, 2));
    expect(() => decodeSnapshot(buf.subarray(0, buf.length - 1))).toThrow();
    const wrong = buf.slice();
    wrong[0] = MSG_INPUT;
    expect(() => decodeSnapshot(wrong)).toThrow();
  });
});

describe('input codec', () => {
  it('input round trip clamps ax/ay to [-1,1]', () => {
    const buf = encodeInput({ seq: 4_000_000_000, ax: 0.5, ay: -0.25, grab: true });
    expect(buf.byteLength).toBe(9);
    expect(buf[0]).toBe(MSG_INPUT);
    expect(buf.byteLength).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    const d = decodeInput(buf)!;
    expect(d.seq).toBe(4_000_000_000);
    expect(d.grab).toBe(true);
    expect(Math.abs(d.ax - 0.5)).toBeLessThan(1 / 127);
    expect(Math.abs(d.ay + 0.25)).toBeLessThan(1 / 127);

    const hi = decodeInput(encodeInput({ seq: 1, ax: 9, ay: -9, grab: false }))!;
    expect(hi.ax).toBe(1);
    expect(hi.ay).toBe(-1);
    expect(hi.grab).toBe(false);
  });

  it('clamps a hostile -128 byte to -1', () => {
    const buf = encodeInput({ seq: 1, ax: 0, ay: 0, grab: false });
    new DataView(buf.buffer, buf.byteOffset).setInt8(5, -128);
    expect(decodeInput(buf)!.ax).toBe(-1);
  });

  it('decodeInput returns null for a 3-byte or 300-byte buffer', () => {
    expect(decodeInput(new Uint8Array(3))).toBeNull();
    expect(decodeInput(new Uint8Array(300))).toBeNull();
    expect(decodeInput(new Uint8Array(0))).toBeNull();
    expect(decodeInput(new Uint8Array(8))).toBeNull();
  });

  it('decodeInput returns null for the wrong type tag', () => {
    const buf = encodeInput({ seq: 1, ax: 0, ay: 0, grab: false });
    buf[0] = MSG_SNAPSHOT;
    expect(decodeInput(buf)).toBeNull();
  });

  it('exports the client message cap', () => {
    expect(MAX_MESSAGE_BYTES).toBe(256);
  });
});

describe('recording codec', () => {
  function makeRecording(): Recording {
    const frames = new Int16Array(350 * 2);
    for (let i = 0; i < frames.length; i++) frames[i] = (i * 37) % 2560;
    return {
      id: 'rec-é-1',
      layoutId: 'layout-3',
      visitorId: 'visitor-abc',
      createdAt: 1_796_000_000_123,
      tzOffsetMin: -420,
      country: 'ID',
      initials: 'ABC',
      frames,
      events: [
        { t: 0.5, kind: 'scoop', presentId: 3, seat: 0 },
        { t: 12.25, kind: 'grab', seat: 2 },
        { t: 20, kind: 'release', presentId: 65534 },
        { t: 34.5, kind: 'deliver', presentId: 0, seat: 254 },
        { t: 1, kind: 'scoop' },
      ],
    };
  }

  it('recording round trip', () => {
    const r = makeRecording();
    const d = decodeRecording(encodeRecording(r));
    expect(d).toEqual(r);
    expect(d.frames).toBeInstanceOf(Int16Array);
    expect(d.frames.length).toBe(700);
  });

  it('round trips null country and initials and empty arrays', () => {
    const r: Recording = { ...makeRecording(), country: null, initials: null, frames: new Int16Array(0), events: [] };
    expect(decodeRecording(encodeRecording(r))).toEqual(r);
  });

  it('throws on a truncated recording', () => {
    const buf = encodeRecording(makeRecording());
    expect(() => decodeRecording(buf.subarray(0, buf.length - 3))).toThrow();
    expect(() => decodeRecording(new Uint8Array(2))).toThrow();
  });

  it('quantizeAxis is what the wire carries: clamped to [-1, 1] in 127ths, NaN as 0', () => {
    expect(quantizeAxis(0.5)).toBe(Math.round(0.5 * 127) / 127);
    expect(quantizeAxis(3)).toBe(1);
    expect(quantizeAxis(-3)).toBe(-1);
    expect(quantizeAxis(Number.NaN)).toBe(0);
    for (const v of [-1, -0.33, 0, 0.004, 0.77, 1]) {
      expect(decodeInput(encodeInput({ seq: 1, ax: v, ay: v, grab: false }))?.ax).toBeCloseTo(quantizeAxis(v), 12);
    }
  });
});

import { describe, expect, it } from 'vitest';
import { TAPE_STEP_SEC, Tape, rewindProgress } from '../src/client/tape';
import type { PondSnapshot } from '../src/shared/codec';

function view(loopT: number, x: number, over: Partial<PondSnapshot> = {}): PondSnapshot {
  return {
    serverT: 100 + loopT,
    phase: 'loop',
    loopIndex: 0,
    loopT,
    ackSeq: 0,
    bodies: [{ id: 1, seat: 0, role: 'rival', x, y: 50, vx: 0, vy: 0, stack: 0, gold: false, alive: x < 300, tugTarget: -1 }],
    presents: [{ id: 1, x: 10, y: 10, state: loopT < 5 ? 'falling' : 'ice' }],
    iceChanges: [],
    ...over,
  };
}

/** A loop recorded at 30 frames a second, a body moving 10 px per second of loop time. */
function recorded(sec: number): Tape {
  const tape = new Tape();
  for (let i = 0; i <= sec * 30; i++) tape.record(view(i / 30, (i / 30) * 10));
  return tape;
}

describe('Tape', () => {
  it('plays the loop backwards: the end first, the start last', () => {
    const tape = recorded(35);
    expect(tape.play(0)?.loopT).toBeCloseTo(35, 0);
    expect(tape.play(0)?.bodies[0]?.x).toBeCloseTo(350, -1);
    expect(tape.play(1)?.loopT).toBe(0);
    expect(tape.play(1)?.bodies[0]?.x).toBe(0);
    // Fallen bodies rise again and landed presents go back up as the tape runs.
    expect(tape.play(0)?.bodies[0]?.alive).toBe(false);
    expect(tape.play(1)?.bodies[0]?.alive).toBe(true);
    expect(tape.play(1)?.presents[0]?.state).toBe('falling');
  });

  it('keeps one frame per TAPE_STEP_SEC of loop time', () => {
    const tape = recorded(35);
    expect(tape.size).toBe(Math.floor(35 / TAPE_STEP_SEC) + 1);
  });

  it('a new loop starts a new tape, and nothing is recorded outside a loop', () => {
    const tape = recorded(10);
    tape.record(view(0.5, 0, { phase: 'rewind' }));
    expect(tape.play(0)?.loopT).toBeCloseTo(10, 0);
    tape.record(view(0, 0, { loopIndex: 1 }));
    expect(tape.size).toBe(1);
    tape.clear();
    expect(tape.play(0.5)).toBeNull();
  });

  it('rewindProgress eases in and out over the rewind', () => {
    expect(rewindProgress(0, 2)).toBe(0);
    expect(rewindProgress(2, 2)).toBe(1);
    expect(rewindProgress(1, 2)).toBeCloseTo(0.5, 5);
    expect(rewindProgress(0.2, 2)).toBeLessThan(0.1);
    expect(rewindProgress(5, 2)).toBe(1);
  });
});

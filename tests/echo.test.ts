import { describe, expect, it } from 'vitest';
import { CELL_PX, GRID_H, GRID_W, LOOP_SEC, SIM_HZ } from '../src/shared/constants';
import { createIce } from '../src/shared/ice';
import { step } from '../src/shared/step';
import type { PondState } from '../src/shared/step';
import { Recorder, applyEchoEvent, dueEvents, echoInput, recordedPosition, showsPlay } from '../src/server/echo';
import type { Body, Input, Present, RecordedEvent, Recording } from '../src/shared/types';

const DT = 1 / SIM_HZ;

function makeBody(over: Partial<Body> = {}): Body {
  return {
    id: 1,
    seat: 0,
    kind: 'self-echo',
    name: 'echo',
    pos: { x: 100, y: 192 },
    vel: { x: 0, y: 0 },
    stack: 0,
    gold: false,
    alive: true,
    tug: null,
    sledPos: { x: 40, y: 40 },
    ...over,
  };
}

function makeState(bodies: Body[], presents: Present[] = []): PondState {
  return { t: 0, ice: createIce(GRID_W, GRID_H), bodies, presents, events: [], scores: new Map() };
}

function icePresent(id: number, x: number, y: number): Present {
  return { id, pos: { x, y }, value: 1, state: 'ice', landAt: 0 };
}

function recordingOf(positions: [number, number][], events: RecordedEvent[] = []): Recording {
  const frames = new Int16Array(positions.length * 2);
  positions.forEach(([x, y], i) => {
    frames[2 * i] = Math.round(x * 4);
    frames[2 * i + 1] = Math.round(y * 4);
  });
  return {
    id: 'r', layoutId: 'l', visitorId: 'v', createdAt: 0, tzOffsetMin: 0, country: null, initials: null,
    frames, events,
  };
}

/** Straight run along y=192 from x=100 at 60 px/s, sampled at 10 Hz for 8 s. */
function lineRecording(): Recording {
  return recordingOf(Array.from({ length: 80 }, (_, i) => [100 + 6 * i, 192] as [number, number]));
}

function drive(state: PondState, rec: Recording, echo: Body, seconds: number, each?: (t: number) => void): void {
  const ticks = Math.round(seconds * SIM_HZ);
  for (let i = 0; i < ticks; i++) {
    const t = i * DT;
    each?.(t);
    step(state, new Map<number, Input>([[echo.id, echoInput(echo, rec, t)]]), DT);
  }
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

describe('recorder', () => {
  it('samples 10 Hz over a 35 s loop', () => {
    const body = makeBody();
    const rec = new Recorder(body.id);
    for (let i = 0; i < LOOP_SEC * SIM_HZ; i++) rec.sample(i * DT, body);
    const out = rec.finish({ id: 'r', layoutId: 'l', visitorId: 'v', createdAt: 0, tzOffsetMin: 0, country: null, initials: null });
    expect(out.frames).toBeInstanceOf(Int16Array);
    expect(out.frames.length).toBe(2 * 350);
    expect(out.frames[0]).toBe(400);
    expect(out.frames[1]).toBe(768);
  });

  it('ignores extra calls between samples and keeps events in order', () => {
    const body = makeBody();
    const rec = new Recorder(body.id);
    for (let i = 0; i < 31; i++) rec.sample(i * DT, body);
    rec.event({ t: 0.5, kind: 'scoop', presentId: 2 });
    rec.event({ t: 1.2, kind: 'deliver' });
    const out = rec.finish({ id: 'r', layoutId: 'l', visitorId: 'v', createdAt: 0, tzOffsetMin: 0, country: null, initials: null });
    expect(out.frames.length).toBe(2 * 11);
    expect(out.events.map((e) => e.kind)).toEqual(['scoop', 'deliver']);
  });

  it('dueEvents returns events in (prevT, t]', () => {
    const rec = recordingOf([[0, 0]], [
      { t: 0, kind: 'scoop', presentId: 1 },
      { t: 1, kind: 'deliver' },
      { t: 2, kind: 'scoop', presentId: 2 },
    ]);
    expect(dueEvents(rec, -1, 0).map((e) => e.t)).toEqual([0]);
    expect(dueEvents(rec, 0, 1).map((e) => e.t)).toEqual([1]);
    expect(dueEvents(rec, 1, 1.9)).toEqual([]);
  });
});

describe('showsPlay', () => {
  /** A run that walks `px` pixels in total, back and forth along x, over 35 s. */
  const pacing = (px: number): [number, number][] =>
    Array.from({ length: 350 }, (_, i) => {
      const step = px / 349;
      const d = i * step;
      const leg = d % (2 * CELL_PX);
      return [100 + (leg < CELL_PX ? leg : 2 * CELL_PX - leg), 192];
    });

  it('a run that never moved 4 cells and did nothing is not play', () => {
    expect(showsPlay(recordingOf(Array.from({ length: 350 }, () => [100, 192])))).toBe(false);
    expect(showsPlay(recordingOf(pacing(4 * CELL_PX - 4)))).toBe(false);
    // Letting go of nothing is not play either.
    expect(showsPlay(recordingOf(pacing(10), [{ t: 3, kind: 'release' }]))).toBe(false);
  });

  it('4 cells of skating in total is play, even back and forth', () => {
    expect(showsPlay(recordingOf(pacing(4 * CELL_PX + 4)))).toBe(true);
  });

  it('a scoop, a grab or a delivery is play, even standing still', () => {
    const still = Array.from({ length: 350 }, (): [number, number] => [100, 192]);
    expect(showsPlay(recordingOf(still, [{ t: 1, kind: 'scoop', presentId: 2 }]))).toBe(true);
    expect(showsPlay(recordingOf(still, [{ t: 1, kind: 'grab', seat: 3 }]))).toBe(true);
    expect(showsPlay(recordingOf(still, [{ t: 1, kind: 'deliver' }]))).toBe(true);
  });
});

describe('echo steering', () => {
  it('follows its recording', () => {
    const rec = lineRecording();
    const echo = makeBody();
    const state = makeState([echo]);
    let close = 0;
    let total = 0;
    drive(state, rec, echo, 7, (t) => {
      const want = recordedPosition(rec, t);
      total += 1;
      if (want !== null && dist(echo.pos, want) <= 24) close += 1;
    });
    expect(close / total).toBeGreaterThanOrEqual(0.9);
  });

  it('knocked echo steers back to its path', () => {
    const rec = lineRecording();
    const echo = makeBody();
    const state = makeState([echo]);
    drive(state, rec, echo, 2);
    echo.vel.y += 240;
    const t0 = state.t;
    let tAfter = 0;
    const ticks = Math.round(1.5 * SIM_HZ);
    for (let i = 0; i < ticks; i++) {
      const t = t0 + i * DT;
      step(state, new Map([[echo.id, echoInput(echo, rec, t)]]), DT);
      tAfter = t0 + (i + 1) * DT;
    }
    const want = recordedPosition(rec, tAfter);
    expect(want).not.toBeNull();
    expect(dist(echo.pos, want as { x: number; y: number })).toBeLessThan(48);
  });

  it('gives neutral input when the recording is empty', () => {
    const rec = recordingOf([]);
    const input = echoInput(makeBody(), rec, 1);
    expect([input.ax, input.ay, input.grab]).toEqual([0, 0, false]);
  });
});

describe('echo events', () => {
  it('scoop event fires when the present is still there', () => {
    const echo = makeBody();
    const state = makeState([echo], [icePresent(3, 102, 192)]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'scoop', presentId: 3 })).toBe('fired');
    expect(state.events.some((e) => e.kind === 'mime')).toBe(false);
    step(state, new Map(), DT);
    expect(echo.stack).toBe(1);
  });

  it('scoop event mimes when the present is gone', () => {
    const echo = makeBody();
    const taken: Present = { ...icePresent(3, 102, 192), state: 'carried', carrierId: 9 };
    const state = makeState([echo], [taken]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'scoop', presentId: 3 })).toBe('mimed');
    expect(state.events).toEqual([{ t: 0, kind: 'mime', bodyId: echo.id, mimeOf: 'scoop' }]);
    step(state, new Map(), DT);
    expect(echo.stack).toBe(0);
    expect(state.scores.size).toBe(0);
    expect(taken.state).toBe('carried');
  });

  it('scoop event mimes when the present is out of reach', () => {
    const echo = makeBody();
    const state = makeState([echo], [icePresent(3, 300, 192)]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'scoop', presentId: 3 })).toBe('mimed');
  });

  it('deliver with an empty stack is a mime', () => {
    const echo = makeBody({ pos: { x: 40, y: 40 } });
    const state = makeState([echo]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'deliver' })).toBe('mimed');
    expect(state.events).toEqual([{ t: 0, kind: 'mime', bodyId: echo.id, mimeOf: 'deliver' }]);
    expect(state.scores.size).toBe(0);
  });

  it('deliver fires with a stack at the sled and banks it on the step', () => {
    const echo = makeBody({ pos: { x: 40, y: 40 }, stack: 2 });
    const state = makeState([echo]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'deliver' })).toBe('fired');
    step(state, new Map(), DT);
    expect(state.scores.get(echo.id)).toBe(2);
  });

  it('deliver mimes when the stack is not at the sled', () => {
    const echo = makeBody({ stack: 2 });
    const state = makeState([echo]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'deliver' })).toBe('mimed');
    expect(echo.stack).toBe(2);
  });

  it('grab fires on a laden seat in reach, holds, and releases on cue', () => {
    const echo = makeBody({ pos: { x: 300, y: 192 } });
    const other = makeBody({ id: 2, seat: 3, kind: 'bot', pos: { x: 320, y: 192 }, stack: 2 });
    const state = makeState([echo, other]);
    const rec = recordingOf([[300, 192]]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'grab', seat: 3 })).toBe('fired');
    step(state, new Map([[echo.id, echoInput(echo, rec, 1)]]), DT);
    expect(echo.tug?.targetId).toBe(2);
    step(state, new Map([[echo.id, echoInput(echo, rec, 1.1)]]), DT);
    expect(echo.tug).not.toBeNull();
    expect(applyEchoEvent(state, echo, { t: 2, kind: 'release', seat: 3 })).toBe('fired');
    step(state, new Map([[echo.id, echoInput(echo, rec, 2)]]), DT);
    expect(echo.tug).toBeNull();
    expect(state.events.some((e) => e.kind === 'release' && e.bodyId === echo.id)).toBe(true);
  });

  it('grab mimes on an empty, far or fallen seat, and release mimes when not tugging', () => {
    const echo = makeBody({ pos: { x: 300, y: 192 } });
    const empty = makeBody({ id: 2, seat: 3, pos: { x: 320, y: 192 } });
    const far = makeBody({ id: 3, seat: 4, pos: { x: 500, y: 192 }, stack: 1 });
    const gone = makeBody({ id: 4, seat: 5, pos: { x: 310, y: 192 }, stack: 1, alive: false });
    const state = makeState([echo, empty, far, gone]);
    for (const seat of [3, 4, 5, 6]) {
      expect(applyEchoEvent(state, echo, { t: 1, kind: 'grab', seat })).toBe('mimed');
    }
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'release', seat: 3 })).toBe('mimed');
    expect(state.events.filter((e) => e.kind === 'mime')).toHaveLength(5);
    step(state, new Map([[echo.id, echoInput(echo, recordingOf([[300, 192]]), 1)]]), DT);
    expect(echo.tug).toBeNull();
  });

  it('grab mimes when a non-recorded laden body is closer', () => {
    const echo = makeBody({ pos: { x: 300, y: 192 } });
    const recorded = makeBody({ id: 2, seat: 3, pos: { x: 322, y: 192 }, stack: 1 });
    const closer = makeBody({ id: 3, seat: 4, pos: { x: 310, y: 192 }, stack: 1 });
    const state = makeState([echo, recorded, closer]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'grab', seat: 3 })).toBe('mimed');
    step(state, new Map([[echo.id, echoInput(echo, recordingOf([[300, 192]]), 1)]]), DT);
    expect(echo.tug).toBeNull();
  });

  it('a fired grab never tugs another body that becomes nearer during the tick', () => {
    const echo = makeBody({ pos: { x: 300, y: 192 } });
    const recorded = makeBody({ id: 2, seat: 3, pos: { x: 320, y: 192 }, stack: 1 });
    // Out of reach at check time (36 px), then skates to about 318 px, nearer than the recorded seat.
    const rival = makeBody({ id: 3, seat: 4, pos: { x: 336, y: 192 }, vel: { x: -600, y: 0 }, stack: 1 });
    const state = makeState([echo, recorded, rival]);
    expect(applyEchoEvent(state, echo, { t: 1, kind: 'grab', seat: 3 })).toBe('fired');
    step(state, new Map([[echo.id, echoInput(echo, recordingOf([[300, 192]]), 1)]]), DT);
    expect(rival.pos.x).toBeLessThan(recorded.pos.x);
    expect(echo.tug?.targetId).not.toBe(3);
  });

  it('a fallen echo stays out for the rest of the loop', () => {
    const echo = makeBody({ alive: false });
    const state = makeState([echo], [icePresent(3, 100, 192)]);
    const input = echoInput(echo, lineRecording(), 3);
    expect([input.ax, input.ay, input.grab]).toEqual([0, 0, false]);
    applyEchoEvent(state, echo, { t: 3, kind: 'scoop', presentId: 3 });
    applyEchoEvent(state, echo, { t: 4, kind: 'deliver' });
    expect(state.events).toEqual([]);
    expect(echo.stack).toBe(0);
  });
});

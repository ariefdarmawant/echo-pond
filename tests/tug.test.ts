import { describe, expect, it } from 'vitest';
import { FLING_MAX, GRID_H, GRID_W, TUG_FULL_SEC, TUG_REACH } from '../src/shared/constants';
import { IceStage, cellOf, createIce, stageAt } from '../src/shared/ice';
import { step, tugTension } from '../src/shared/step';
import type { PondState } from '../src/shared/step';
import type { Body, Input } from '../src/shared/types';

const DT = 1 / 30;

function makeBody(over: Partial<Body> = {}): Body {
  return {
    id: 1,
    seat: 0,
    kind: 'human',
    name: 'b',
    pos: { x: 300, y: 192 },
    vel: { x: 0, y: 0 },
    stack: 0,
    gold: false,
    alive: true,
    tug: null,
    sledPos: { x: 40, y: 40 },
    ...over,
  };
}

function makeState(bodies: Body[]): PondState {
  return { t: 0, ice: createIce(GRID_W, GRID_H), bodies, presents: [], events: [], scores: new Map() };
}

function grabs(...ids: number[]): Map<number, Input> {
  return new Map(ids.map((id) => [id, { seq: 0, ax: 0, ay: 0, grab: true }]));
}

function run(state: PondState, inputs: Map<number, Input>, steps: number): void {
  for (let i = 0; i < steps; i++) step(state, inputs, DT);
}

/** Tugger (id 1, empty) at x=300 pulls target (id 2, one present) at x=320 for `steps`, then lets go. */
function tugThenRelease(steps: number): { state: PondState; target: Body } {
  const target = makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 });
  const state = makeState([makeBody(), target]);
  run(state, grabs(1), steps);
  step(state, new Map(), DT);
  return { state, target };
}

describe('tug and release', () => {
  it('grab starts a tug only on a body carrying presents', () => {
    const empty = makeState([makeBody(), makeBody({ id: 2, pos: { x: 320, y: 192 } })]);
    run(empty, grabs(1), 3);
    expect((empty.bodies[0] as Body).tug).toBeNull();
    expect(empty.events.some((e) => e.kind === 'grab')).toBe(false);

    const laden = makeState([makeBody(), makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 2 })]);
    run(laden, grabs(1), 1);
    const tugger = laden.bodies[0] as Body;
    expect(tugger.tug?.targetId).toBe(2);
    expect(laden.events.filter((e) => e.kind === 'grab')).toHaveLength(1);

    const far = makeState([makeBody(), makeBody({ id: 2, pos: { x: 300 + TUG_REACH + 5, y: 192 }, stack: 2 })]);
    run(far, grabs(1), 3);
    expect((far.bodies[0] as Body).tug).toBeNull();
  });

  it('tugTension grows with tug time, caps at 1, and is 0 when not tugging', () => {
    const state = makeState([makeBody(), makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 })]);
    const tugger = state.bodies[0] as Body;
    expect(tugTension(tugger, 0)).toBe(0);
    run(state, grabs(1), 1);
    const half = (TUG_FULL_SEC / 2) / DT;
    run(state, grabs(1), Math.round(half));
    expect(tugTension(tugger, state.t)).toBeCloseTo(0.5, 1);
    expect(tugTension(tugger, state.t + 100)).toBe(1);
  });

  it('release flings the target away and the fling grows with tug time', () => {
    const short = tugThenRelease(9);
    const long = tugThenRelease(36);
    const vShort = short.target.vel.x;
    const vLong = long.target.vel.x;
    expect(vShort).toBeGreaterThan(0);
    expect(vLong).toBeGreaterThan(vShort * 2);
    expect(Math.abs(short.target.vel.y)).toBeLessThan(1e-6);
    expect(short.state.events.some((e) => e.kind === 'release' && e.bodyId === 1)).toBe(true);
    expect((short.state.bodies[0] as Body).tug).toBeNull();
    expect(short.target.stack).toBe(1);
  });

  it('the fling is capped at FLING_MAX', () => {
    const { target } = tugThenRelease(Math.round(TUG_FULL_SEC / DT) * 2);
    expect(target.vel.x).toBeCloseTo(FLING_MAX, 3);
  });

  it('a long tug loads the ice under both bodies', () => {
    const target = makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 });
    const tugger = makeBody();
    const state = makeState([tugger, target]);
    expect(cellOf(tugger.pos)).not.toBe(cellOf(target.pos));
    run(state, grabs(1), 90);
    expect(tugger.tug).not.toBeNull();
    expect(stageAt(state.ice, cellOf(tugger.pos))).toBe(IceStage.Grey);
    expect(stageAt(state.ice, cellOf(target.pos))).toBe(IceStage.Grey);
  });

  it('three-way tug: two tuggers on one target sum their pull', () => {
    const one = tugThenRelease(18).target.vel.x;
    const target = makeBody({ id: 3, pos: { x: 320, y: 192 }, stack: 1 });
    const state = makeState([makeBody({ id: 1 }), makeBody({ id: 2 }), target]);
    run(state, grabs(1, 2), 18);
    step(state, new Map(), DT);
    expect(target.vel.x).toBeCloseTo(one * 2, 3);
    expect(state.events.filter((e) => e.kind === 'release')).toHaveLength(2);
  });

  it('releasing while the target stands on sagging ice drops it after the sag', () => {
    const target = makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 });
    const tugger = makeBody();
    const state = makeState([tugger, target]);
    for (let row = 10; row <= 14; row++) {
      for (let col = 20; col <= 24; col++) {
        const cell = row * GRID_W + col;
        state.ice.stage[cell] = IceStage.Sagging;
      }
    }
    run(state, grabs(1), 9);
    step(state, new Map(), DT);
    expect(target.alive).toBe(true);
    run(state, new Map(), 30);
    expect(target.alive).toBe(false);
    expect(tugger.alive).toBe(true);
    const fall = state.events.find((e) => e.kind === 'fall' && e.bodyId === 2);
    expect(fall?.byId).toBe(1);
  });

  it('a fall long after the release is not blamed on the releaser', () => {
    const target = makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 });
    const state = makeState([makeBody(), target]);
    run(state, grabs(1), 9);
    step(state, new Map(), DT);
    state.t += 3;
    const cell = cellOf(target.pos);
    state.ice.stage[cell] = IceStage.Hole;
    step(state, new Map(), DT);
    const fall = state.events.find((e) => e.kind === 'fall' && e.bodyId === 2);
    expect(fall).toBeDefined();
    expect(fall?.byId).toBeUndefined();
  });

  it('the tug breaks without a fling when the target slips away or empties', () => {
    const slip = makeState([makeBody(), makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 })]);
    run(slip, grabs(1), 3);
    (slip.bodies[1] as Body).pos.x = 300 + TUG_REACH * 1.5 + 4;
    run(slip, grabs(1), 1);
    expect((slip.bodies[0] as Body).tug).toBeNull();
    expect(slip.events.some((e) => e.kind === 'release')).toBe(false);

    const empty = makeState([makeBody(), makeBody({ id: 2, pos: { x: 320, y: 192 }, stack: 1 })]);
    run(empty, grabs(1), 3);
    (empty.bodies[1] as Body).stack = 0;
    run(empty, grabs(1), 1);
    expect((empty.bodies[0] as Body).tug).toBeNull();
    expect((empty.bodies[1] as Body).vel.x).toBeCloseTo(0, 6);
  });
});

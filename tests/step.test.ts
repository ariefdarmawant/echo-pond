import { describe, expect, it } from 'vitest';
import { CELL_PX, GOLD_VALUE, GRID_H, GRID_W, SCOOP_REACH_PX } from '../src/shared/constants';
import { IceStage, cellOf, createIce } from '../src/shared/ice';
import { step } from '../src/shared/step';
import type { PondState } from '../src/shared/step';
import type { Body, Input, Present } from '../src/shared/types';

const DT = 1 / 30;
const SLED = { x: 40, y: 40 };

function makeBody(over: Partial<Body> = {}): Body {
  return {
    id: 1,
    seat: 0,
    kind: 'human',
    name: 'me',
    pos: { x: 320, y: 192 },
    vel: { x: 0, y: 0 },
    stack: 0,
    gold: false,
    alive: true,
    tug: null,
    sledPos: { ...SLED },
    ...over,
  };
}

function makeState(bodies: Body[], presents: Present[] = []): PondState {
  return { t: 0, ice: createIce(GRID_W, GRID_H), bodies, presents, events: [], scores: new Map() };
}

function present(over: Partial<Present> = {}): Present {
  return { id: 100, pos: { x: 0, y: 0 }, value: 1, state: 'ice', landAt: 0, ...over };
}

function input(ax: number, ay: number): Map<number, Input> {
  return new Map([[1, { seq: 0, ax, ay, grab: false }]]);
}

function run(state: PondState, inputs: Map<number, Input>, steps: number): void {
  for (let i = 0; i < steps; i++) step(state, inputs, DT);
}

describe('step', () => {
  it('skating has momentum', () => {
    const s = makeState([makeBody()]);
    const body = s.bodies[0] as Body;
    step(s, input(1, 0), DT);
    expect(body.vel.x).toBeGreaterThan(0);
    let prev = body.vel.x;
    for (let i = 0; i < 5; i++) {
      step(s, input(0, 0), DT);
      expect(body.vel.x).toBeGreaterThan(0);
      expect(body.vel.x).toBeLessThan(prev);
      prev = body.vel.x;
    }
  });

  it('stack makes turns wider', () => {
    const turn = (stack: number): number => {
      const body = makeBody({ stack, vel: { x: 100, y: 0 } });
      const s = makeState([body]);
      run(s, input(0, 1), 10);
      return Math.atan2(body.vel.y, body.vel.x);
    };
    expect(turn(6)).toBeGreaterThan(0);
    expect(turn(6)).toBeLessThan(turn(0));
  });

  it('never exceeds max speed and stays inside the pond', () => {
    const body = makeBody({ pos: { x: 5, y: 5 } });
    const s = makeState([body]);
    run(s, input(-1, -1), 90);
    expect(body.pos.x).toBeGreaterThanOrEqual(0);
    expect(body.pos.y).toBeGreaterThanOrEqual(0);
    expect(body.vel.x).toBeGreaterThanOrEqual(0);
    const far = makeBody({ pos: { x: GRID_W * CELL_PX - 5, y: GRID_H * CELL_PX - 5 } });
    const s2 = makeState([far]);
    run(s2, input(1, 1), 90);
    expect(far.pos.x).toBeLessThanOrEqual(GRID_W * CELL_PX);
    expect(far.pos.y).toBeLessThanOrEqual(GRID_H * CELL_PX);
  });

  it('scooping a present in reach adds to the stack and emits scoop', () => {
    const body = makeBody();
    const p = present({ pos: { x: 320 + SCOOP_REACH_PX - 1, y: 192 } });
    const far = present({ id: 101, pos: { x: 320 + SCOOP_REACH_PX + 20, y: 192 } });
    const s = makeState([body], [p, far]);
    step(s, input(0, 0), DT);
    expect(body.stack).toBe(1);
    expect(body.gold).toBe(false);
    expect(p.state).toBe('carried');
    expect(p.carrierId).toBe(body.id);
    expect(far.state).toBe('ice');
    expect(s.events.filter((e) => e.kind === 'scoop')).toEqual([
      expect.objectContaining({ bodyId: body.id, value: 1, presentId: p.id }),
    ]);
  });

  it('scooping gold sets gold', () => {
    const body = makeBody();
    const g = present({ value: 5, pos: { ...body.pos } });
    const s = makeState([body], [g]);
    step(s, input(0, 0), DT);
    expect(body.gold).toBe(true);
    expect(body.stack).toBe(1);
  });

  it('does not scoop presents that are still falling or already banked', () => {
    const body = makeBody();
    const falling = present({ id: 100, state: 'falling', pos: { ...body.pos } });
    const banked = present({ id: 101, state: 'banked', pos: { ...body.pos } });
    const s = makeState([body], [falling, banked]);
    step(s, input(0, 0), DT);
    expect(body.stack).toBe(0);
  });

  it('delivering at the sled banks stack value', () => {
    const body = makeBody({ stack: 3, gold: true, pos: { ...SLED } });
    const carried = [
      present({ id: 100, state: 'carried', carrierId: 1, value: 5 }),
      present({ id: 101, state: 'carried', carrierId: 1 }),
      present({ id: 102, state: 'carried', carrierId: 1 }),
    ];
    const s = makeState([body], carried);
    step(s, input(0, 0), DT);
    expect(s.scores.get(body.id)).toBe(3 + GOLD_VALUE - 1);
    expect(body.stack).toBe(0);
    expect(body.gold).toBe(false);
    expect(carried.every((p) => p.state === 'banked')).toBe(true);
    expect(s.events.filter((e) => e.kind === 'deliver')).toEqual([
      expect.objectContaining({ bodyId: body.id, value: 3 + GOLD_VALUE - 1 }),
    ]);
  });

  it('banks plain presents at one point each and accumulates the score', () => {
    const body = makeBody({ stack: 2, pos: { ...SLED } });
    const s = makeState([body]);
    s.scores.set(body.id, 4);
    step(s, input(0, 0), DT);
    expect(s.scores.get(body.id)).toBe(6);
  });

  it('delivers nothing with an empty stack', () => {
    const s = makeState([makeBody({ pos: { ...SLED } })]);
    step(s, input(0, 0), DT);
    expect(s.events).toEqual([]);
    expect(s.scores.size).toBe(0);
  });

  it('weight loads the ice under the body', () => {
    const body = makeBody({ stack: 6 });
    const s = makeState([body]);
    run(s, input(0, 0), 60);
    expect(s.ice.stage[cellOf(body.pos)] as number).toBeGreaterThanOrEqual(IceStage.Grey);
  });

  it('sums the mass of bodies sharing a cell before applying load', () => {
    const a = makeBody({ id: 1 });
    const b = makeBody({ id: 2, pos: { x: 321, y: 193 } });
    const solo = makeState([makeBody()]);
    const duo = makeState([a, b]);
    run(solo, new Map(), 30);
    run(duo, new Map(), 30);
    const cell = cellOf(a.pos);
    // (1 + 1)^2 = 4 load-units/s for two bodies against 1 for one.
    expect(duo.ice.load[cell] as number).toBeCloseTo(4 * (solo.ice.load[cell] as number), 3);
  });

  it('falling through spills presents next to the hole', () => {
    const body = makeBody({ stack: 2, gold: true });
    const cell = cellOf(body.pos);
    const carried = [
      present({ id: 100, state: 'carried', carrierId: 1, value: 5 }),
      present({ id: 101, state: 'carried', carrierId: 1 }),
    ];
    const s = makeState([body], carried);
    s.ice.stage[cell] = IceStage.Sagging;
    s.ice.sagStart[cell] = 0;
    s.t = 1;
    step(s, input(0, 0), DT);
    expect(s.ice.stage[cell]).toBe(IceStage.Hole);
    expect(body.alive).toBe(false);
    expect(body.stack).toBe(0);
    expect(body.gold).toBe(false);
    expect(s.events.filter((e) => e.kind === 'fall')).toEqual([expect.objectContaining({ bodyId: body.id, cell, value: 2 })]);
    const col = cell % GRID_W;
    const row = Math.floor(cell / GRID_W);
    for (const p of carried) {
      expect(p.state).toBe('ice');
      expect(p.carrierId).toBeUndefined();
      const pc = cellOf(p.pos);
      expect(pc).not.toBe(cell);
      expect(Math.abs((pc % GRID_W) - col)).toBeLessThanOrEqual(1);
      expect(Math.abs(Math.floor(pc / GRID_W) - row)).toBeLessThanOrEqual(1);
      expect(s.ice.stage[pc]).not.toBe(IceStage.Hole);
    }
    expect(carried.map((p) => p.value)).toEqual([5, 1]);
  });

  it('spills a stack that has no present objects by minting them', () => {
    const body = makeBody({ stack: 3, gold: true });
    const cell = cellOf(body.pos);
    const s = makeState([body]);
    s.ice.stage[cell] = IceStage.Hole;
    step(s, input(0, 0), DT);
    expect(s.presents).toHaveLength(3);
    expect(s.presents.map((p) => p.value).sort()).toEqual([1, 1, 5]);
    expect(s.presents.every((p) => p.state === 'ice')).toBe(true);
    expect(new Set(s.presents.map((p) => p.id)).size).toBe(3);
  });

  it('dead bodies do not move, load ice, scoop or deliver', () => {
    const body = makeBody({ alive: false, stack: 3, pos: { ...SLED } });
    const p = present({ pos: { ...SLED } });
    const s = makeState([body], [p]);
    run(s, input(1, 0), 30);
    expect(body.pos).toEqual(SLED);
    expect(s.ice.load.every((v) => v === 0)).toBe(true);
    expect(p.state).toBe('ice');
    expect(s.scores.size).toBe(0);
  });

  it('inputs are clamped', () => {
    const a = makeBody();
    const b = makeBody();
    const sa = makeState([a]);
    const sb = makeState([b]);
    run(sa, input(9, -9), 10);
    run(sb, input(1, -1), 10);
    expect(a.vel).toEqual(b.vel);
    expect(a.pos).toEqual(b.pos);
  });

  it('advances t and ignores non-finite input', () => {
    const body = makeBody();
    const s = makeState([body]);
    step(s, input(Number.NaN, Number.POSITIVE_INFINITY), DT);
    expect(s.t).toBeCloseTo(DT, 9);
    expect(Number.isFinite(body.vel.x)).toBe(true);
    expect(body.vel.y).toBeGreaterThan(0);
  });
});

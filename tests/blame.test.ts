import { describe, expect, it } from 'vitest';
import { GRID_H, GRID_W, SIM_HZ } from '../src/shared/constants';
import { IceStage, cellOf, createIce } from '../src/shared/ice';
import { step } from '../src/shared/step';
import type { PondState } from '../src/shared/step';
import { HoleBlame, fallConsequence } from '../src/server/blame';
import type { Body, BodyKind, Input } from '../src/shared/types';

const DT = 1 / SIM_HZ;

function body(id: number, kind: BodyKind, x: number, y: number, stack = 0): Body {
  return {
    id, seat: id, kind, name: `b${id}`, pos: { x, y }, vel: { x: 0, y: 0 }, stack, gold: false, alive: true,
    tug: null, sledPos: { x: 600, y: 360 },
  };
}

function makeState(bodies: Body[]): PondState {
  return { t: 0, ice: createIce(GRID_W, GRID_H), bodies, presents: [], events: [], scores: new Map() };
}

/** Steps until `cell` is a hole (or the time limit), running the blame tracker around every step. */
function runUntilHole(
  state: PondState,
  blame: HoleBlame<string>,
  family: Map<number, string>,
  cell: number,
  inputs: Map<number, Input> = new Map(),
  maxSec = 60,
): void {
  for (let i = 0; i < maxSec * SIM_HZ && state.ice.stage[cell] !== IceStage.Hole; i++) {
    blame.beforeStep(state.ice);
    step(state, inputs, DT);
    blame.afterStep(state, (b) => family.get(b.id) ?? null);
  }
  expect(state.ice.stage[cell]).toBe(IceStage.Hole);
}

describe('HoleBlame', () => {
  it('a hole belongs to the human family that loaded the cell most', () => {
    // Same cell: family A's body carries 2 (mass 1.7), family B's carries none (mass 1), and a
    // stranger carries 4 (mass 2.4) but belongs to no family.
    const a = body(1, 'human', 100, 100, 2);
    const b = body(2, 'self-echo', 101, 101, 0);
    const s = body(3, 'stranger-echo', 102, 102, 4);
    const state = makeState([a, b, s]);
    const blame = new HoleBlame<string>(GRID_W * GRID_H);
    const cell = cellOf(a.pos);
    runUntilHole(state, blame, new Map([[1, 'A'], [2, 'B']]), cell);
    expect(blame.ownerOf(cell)).toBe('A');
  });

  it('sums a family across its bodies', () => {
    // Family B has two empty bodies (mass 2 in all) against family A's single laden one (mass 1.7).
    const a = body(1, 'human', 100, 100, 2);
    const b1 = body(2, 'human', 101, 101, 0);
    const b2 = body(3, 'self-echo', 102, 102, 0);
    const state = makeState([a, b1, b2]);
    const blame = new HoleBlame<string>(GRID_W * GRID_H);
    const cell = cellOf(a.pos);
    runUntilHole(state, blame, new Map([[1, 'A'], [2, 'B'], [3, 'B']]), cell);
    expect(blame.ownerOf(cell)).toBe('B');
  });

  it('a hole only strangers and bots loaded belongs to nobody', () => {
    const s = body(1, 'stranger-echo', 100, 100, 6);
    const state = makeState([s]);
    const blame = new HoleBlame<string>(GRID_W * GRID_H);
    const cell = cellOf(s.pos);
    runUntilHole(state, blame, new Map(), cell);
    expect(blame.ownerOf(cell)).toBeNull();
  });

  it('the tug load under a target counts for the tugger', () => {
    const tugger = body(1, 'human', 100, 100, 0);
    const target = body(2, 'stranger-echo', 120, 100, 4);
    tugger.tug = { targetId: 2, startedAt: 0 };
    const state = makeState([tugger, target]);
    const blame = new HoleBlame<string>(GRID_W * GRID_H);
    const cell = cellOf(target.pos);
    expect(cell).not.toBe(cellOf(tugger.pos));
    const hold = new Map<number, Input>([[1, { seq: 0, ax: 0, ay: 0, grab: true }]]);
    runUntilHole(state, blame, new Map([[1, 'A']]), cell, hold);
    expect(blame.ownerOf(cell)).toBe('A');
  });
});

describe('fallConsequence', () => {
  it('a stranger or bot sinking in a human hole is a trap by that human', () => {
    for (const victim of ['stranger-echo', 'bot'] as const) {
      expect(fallConsequence({ victim, victimFamily: null, holeOwner: 'H', flungBy: null })).toEqual({ kind: 'trap', by: 'H' });
    }
  });

  it('a fling by a human family is a trap even on an unowned hole', () => {
    expect(fallConsequence({ victim: 'bot', victimFamily: null, holeOwner: null, flungBy: 'H' })).toEqual({ kind: 'trap', by: 'H' });
    // The fling is the closer cause, so it wins over the hole's owner.
    expect(fallConsequence({ victim: 'stranger-echo', victimFamily: null, holeOwner: 'G', flungBy: 'H' })).toEqual({ kind: 'trap', by: 'H' });
  });

  it('a self-echo sinking in its own human hole is a self-drown', () => {
    expect(fallConsequence({ victim: 'self-echo', victimFamily: 'H', holeOwner: 'H', flungBy: null })).toEqual({ kind: 'selfDrown', by: 'H' });
  });

  it('nothing for other falls', () => {
    expect(fallConsequence({ victim: 'self-echo', victimFamily: 'H', holeOwner: 'G', flungBy: null })).toBeNull();
    expect(fallConsequence({ victim: 'self-echo', victimFamily: 'H', holeOwner: null, flungBy: 'H' })).toBeNull();
    expect(fallConsequence({ victim: 'human', victimFamily: 'H', holeOwner: 'G', flungBy: 'G' })).toBeNull();
    expect(fallConsequence({ victim: 'stranger-echo', victimFamily: null, holeOwner: null, flungBy: null })).toBeNull();
  });
});

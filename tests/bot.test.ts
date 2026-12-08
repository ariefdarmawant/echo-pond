import { describe, expect, it } from 'vitest';
import { BOT_PERCEPTION_MS, GRID_H, GRID_W, LOOP_SEC, SIM_HZ } from '../src/shared/constants';
import { IceStage, cellOf, createIce, stageAt } from '../src/shared/ice';
import { LAYOUTS, presentsForLoop } from '../src/shared/layouts';
import { step, tugTension } from '../src/shared/step';
import type { PondState } from '../src/shared/step';
import { DelayedView, PERSONAS, createBotBrain } from '../src/server/bot';
import type { Persona } from '../src/server/bot';
import type { Body, Input, Present } from '../src/shared/types';

const DT = 1 / SIM_HZ;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBody(over: Partial<Body> = {}): Body {
  return {
    id: 1,
    seat: 0,
    kind: 'bot',
    name: 'b',
    pos: { x: 320, y: 192 },
    vel: { x: 0, y: 0 },
    stack: 0,
    gold: false,
    alive: true,
    tug: null,
    sledPos: { x: 40, y: 192 },
    ...over,
  };
}

function makePresent(id: number, x: number, y: number, value: 1 | 5 = 1): Present {
  return { id, pos: { x, y }, value, state: 'ice', landAt: 0 };
}

function makeState(bodies: Body[], presents: Present[] = []): PondState {
  return { t: 0, ice: createIce(GRID_W, GRID_H), bodies, presents, events: [], scores: new Map() };
}

const persona = (over: Partial<Persona> = {}): Persona => ({ name: 'Tester', greed: 0.5, caution: 0.5, bully: 0, ...over });

/** One shared delayed view, one brain per driven body; every other body gets no input. */
function drive(
  state: PondState,
  brains: Map<number, ReturnType<typeof createBotBrain>>,
  seconds: number,
  onTick?: (state: PondState) => void,
): void {
  const view = new DelayedView();
  const steps = Math.round(seconds * SIM_HZ);
  for (let i = 0; i < steps; i++) {
    for (const p of state.presents) if (p.state === 'falling' && state.t >= p.landAt) p.state = 'ice';
    view.push(state.t, state);
    const seen = view.at(state.t);
    const inputs = new Map<number, Input>();
    for (const [id, brain] of brains) {
      const me = state.bodies.find((b) => b.id === id) as Body;
      inputs.set(id, brain.input(seen, me, state.t));
    }
    onTick?.(state);
    step(state, inputs, DT);
  }
}

describe('DelayedView', () => {
  function snapshotAt(t: number): PondState {
    return makeState([makeBody({ pos: { x: t * 100, y: 0 } })]);
  }

  it('bot sees the world BOT_PERCEPTION_MS late', () => {
    const view = new DelayedView();
    for (let i = 0; i <= 40; i++) view.push(i * 0.05, snapshotAt(i * 0.05));
    // now = 2.0 s; the world as of 2.0 - 0.22 = 1.78 s is the newest snapshot at or before it: 1.75 s.
    const seen = view.at(2.0);
    expect((seen.bodies[0] as Body).pos.x).toBeCloseTo(175, 5);
    expect(2.0 - 1.75).toBeGreaterThanOrEqual(BOT_PERCEPTION_MS / 1000);
  });

  it('returns the oldest snapshot while history is shorter than the delay', () => {
    const view = new DelayedView();
    view.push(0, snapshotAt(0));
    view.push(0.05, snapshotAt(0.05));
    expect((view.at(0.1).bodies[0] as Body).pos.x).toBeCloseTo(0, 5);
  });

  it('keeps deep copies and bounds its memory to about a second of history', () => {
    const view = new DelayedView();
    const live = snapshotAt(0);
    view.push(0, live);
    (live.bodies[0] as Body).pos.x = 999;
    live.ice.stage[0] = IceStage.Hole;
    const copy = view.at(0);
    expect((copy.bodies[0] as Body).pos.x).toBe(0);
    expect(copy.ice.stage[0]).toBe(IceStage.White);

    for (let i = 1; i <= 100; i++) view.push(i * 0.05, snapshotAt(i * 0.05));
    // Asking for the far past can only return something from the last second.
    expect((view.at(0).bodies[0] as Body).pos.x).toBeGreaterThanOrEqual((5 - 1) * 100 - 1e-6);
  });

  it('starts over when the clock goes backwards (new set)', () => {
    const view = new DelayedView();
    for (let i = 0; i <= 20; i++) view.push(i * 0.05, snapshotAt(i * 0.05));
    view.push(0, snapshotAt(0));
    expect((view.at(0.1).bodies[0] as Body).pos.x).toBeCloseTo(0, 5);
  });
});

describe('bot brain', () => {
  it('greedy bot heads for the nearest present', () => {
    let nearest = 0;
    const runs = 20;
    for (let seed = 1; seed <= runs; seed++) {
      const state = makeState(
        [makeBody()],
        [makePresent(1, 400, 192), makePresent(2, 320, 40), makePresent(3, 100, 192), makePresent(4, 560, 330)],
      );
      const brain = createBotBrain(persona({ greed: 1, caution: 0, bully: 0 }), mulberry32(seed));
      let firstScooped: number | undefined;
      drive(state, new Map([[1, brain]]), 6, (s) => {
        if (firstScooped === undefined) firstScooped = s.presents.find((p) => p.carrierId === 1)?.id;
      });
      if (firstScooped === 1) nearest++;
    }
    expect(nearest).toBeGreaterThanOrEqual(16);
  });

  it('cautious bot avoids Grey and Sagging cells', () => {
    const state = makeState([makeBody({ pos: { x: 100, y: 192 } })], [makePresent(1, 300, 192)]);
    // Rows 8-15 (y 128..256), columns 10-13 (x 160..224): Grey on top, Sagging below. Sag timers far in the future so they stay Sagging.
    for (let row = 8; row <= 15; row++) {
      for (let col = 10; col <= 13; col++) {
        const cell = row * GRID_W + col;
        state.ice.stage[cell] = row < 12 ? IceStage.Grey : IceStage.Sagging;
        state.ice.sagStart[cell] = 1e6;
      }
    }
    const brain = createBotBrain(persona({ greed: 0.5, caution: 1 }), mulberry32(7));
    const stood: IceStage[] = [];
    drive(state, new Map([[1, brain]]), 12, (s) => {
      const me = s.bodies[0] as Body;
      stood.push(stageAt(s.ice, cellOf(me.pos)));
    });
    expect(stood.filter((st) => st >= IceStage.Grey)).toEqual([]);
    expect((state.bodies[0] as Body).alive).toBe(true);
    // It still got the present, the long way round.
    expect(state.events.some((e) => e.kind === 'scoop')).toBe(true);
  });

  it('bot delivers when its stack reaches its greed limit', () => {
    const scenario = (greed: number) => {
      const state = makeState(
        [makeBody({ stack: 3, pos: { x: 320, y: 192 } })],
        [makePresent(1, 400, 192)],
      );
      const brain = createBotBrain(persona({ greed, caution: 0.2 }), mulberry32(3));
      drive(state, new Map([[1, brain]]), 14);
      return state.events.filter((e) => e.kind === 'scoop' || e.kind === 'deliver').map((e) => e.kind);
    };
    // Cautious-of-weight bot (limit 2) is already over its limit with 3: straight to the sled.
    expect(scenario(0)[0]).toBe('deliver');
    // Greedy bot (limit 7) grabs the present on the way first.
    expect(scenario(1).slice(0, 2)).toEqual(['scoop', 'deliver']);
  });

  it('bot never stands still for more than 2 s', () => {
    const blockedWall = (): PondState => {
      const state = makeState([makeBody({ pos: { x: 100, y: 192 } })], [makePresent(1, 540, 192)]);
      // A Grey wall across the whole pond between the bot and the only present.
      for (let row = 0; row < GRID_H; row++) {
        for (let col = 20; col <= 22; col++) state.ice.stage[row * GRID_W + col] = IceStage.Grey;
      }
      return state;
    };
    for (const state of [makeState([makeBody()]), blockedWall()]) {
      const brain = createBotBrain(persona({ caution: 1 }), mulberry32(11));
      const trail: { x: number; y: number }[] = [];
      drive(state, new Map([[1, brain]]), 24, (s) => {
        const me = s.bodies[0] as Body;
        trail.push({ x: me.pos.x, y: me.pos.y });
      });
      const window = 2 * SIM_HZ;
      for (let i = 0; i + window < trail.length; i++) {
        const slice = trail.slice(i, i + window);
        const xs = slice.map((p) => p.x);
        const ys = slice.map((p) => p.y);
        const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
        expect(span).toBeGreaterThan(4);
      }
    }
  });

  it('bully releases a tug at 75-90% of FLING_MAX tension', () => {
    const oneTick = 1 / SIM_HZ / 1.5;
    for (let seed = 1; seed <= 50; seed++) {
      const target = makeBody({ id: 2, kind: 'human', pos: { x: 335, y: 192 }, stack: 2 });
      const state = makeState([makeBody({ pos: { x: 310, y: 192 } }), target]);
      const brain = createBotBrain(persona({ greed: 0.3, caution: 0.5, bully: 1 }), mulberry32(seed));
      let last = 0;
      let released = -1;
      drive(state, new Map([[1, brain]]), 8, (s) => {
        const me = s.bodies[0] as Body;
        if (me.tug !== null) last = tugTension(me, s.t);
        if (released < 0 && s.events.some((e) => e.kind === 'release' && e.bodyId === 1)) released = last;
      });
      expect(released, `seed ${seed} never released`).toBeGreaterThan(0);
      expect(released).toBeGreaterThanOrEqual(0.75 - 1e-9);
      expect(released).toBeLessThanOrEqual(0.9 + oneTick + 1e-9);
    }
  });

  it('bots also tug other bots, not only humans', () => {
    const layout = LAYOUTS[0]!;
    const rng = mulberry32(2026);
    const bodies: Body[] = [];
    for (let i = 0; i < 6; i++) {
      bodies.push(
        makeBody({
          id: i + 1,
          seat: i,
          kind: i === 0 ? 'human' : 'bot',
          name: i === 0 ? 'you' : (PERSONAS[i] as Persona).name,
          pos: { ...(layout.spawns[i] as { x: number; y: number }) },
          sledPos: { ...(layout.sleds[i] as { x: number; y: number }) },
        }),
      );
    }
    const state = makeState(bodies, presentsForLoop(layout));
    const brains = new Map(bodies.map((b, i) => [b.id, createBotBrain(PERSONAS[i] as Persona, rng)]));
    drive(state, brains, LOOP_SEC);
    const kindOf = (id: number) => state.bodies.find((b) => b.id === id)?.kind;
    const grabs = state.events.filter((e) => e.kind === 'grab');
    const botOnBot = grabs.filter((e) => kindOf(e.bodyId) === 'bot' && kindOf(e.byId as number) === 'bot');
    expect(botOnBot.length).toBeGreaterThanOrEqual(1);
  });

  describe('no pile-ons', () => {
    /** Static world: bully bot 1 at (300,192), score leader 2 laden at (318,192), plus whatever the case adds. */
    function grabsAgainst(bodies: Body[], leaderFlungAt?: number): Input[] {
      const state = makeState(bodies);
      state.scores.set(2, 9);
      if (leaderFlungAt !== undefined) (bodies[1] as Body).lastFlungBy = { id: 3, t: leaderFlungAt };
      const brain = createBotBrain(persona({ greed: 0.3, bully: 1 }), mulberry32(5));
      const view = new DelayedView();
      const out: Input[] = [];
      for (let i = 0; i < 40; i++) {
        state.t = i * 0.05;
        view.push(state.t, state);
        out.push(brain.input(view.at(state.t), bodies[0] as Body, state.t));
      }
      return out;
    }
    const me = () => makeBody({ pos: { x: 300, y: 192 } });
    const leader = () => makeBody({ id: 2, kind: 'human', pos: { x: 318, y: 192 }, stack: 2 });

    it('does not start a tug on a body someone else is already tugging', () => {
      const other = makeBody({ id: 3, pos: { x: 350, y: 192 }, tug: { targetId: 2, startedAt: 0 } });
      const calls = grabsAgainst([me(), leader(), other]);
      expect(calls.filter((c) => c.grab)).toEqual([]);
    });

    it('goes for a different laden body when the leader is already being tugged', () => {
      const other = makeBody({ id: 3, pos: { x: 350, y: 192 }, tug: { targetId: 2, startedAt: 0 } });
      const spare = makeBody({ id: 4, pos: { x: 300, y: 212 }, stack: 1 });
      const grabs = grabsAgainst([me(), leader(), other, spare]).filter((c) => c.grab);
      expect(grabs.length).toBeGreaterThan(0);
      expect(grabs.every((c) => c.grabTarget === 4)).toBe(true);
    });

    it('does not pick a target that was flung within the last 2 s', () => {
      const other = makeBody({ id: 3, pos: { x: 350, y: 192 } });
      expect(grabsAgainst([me(), leader(), other], 0).filter((c) => c.grab)).toEqual([]);
    });
  });

  it('no more than 2 bots tug the leading human at the same instant', () => {
    let tugsOnHuman = 0;
    // Seeds 1 and 2 are the ones that piled 3 bots on the human before claims existed.
    for (const seed of [1, 2]) {
      const layout = LAYOUTS[0]!;
      const rng = mulberry32(seed);
      const bodies: Body[] = [];
      for (let i = 0; i < 6; i++) {
        bodies.push(
          makeBody({
            id: i + 1,
            seat: i,
            kind: i === 0 ? 'human' : 'bot',
            pos: { ...(layout.spawns[i] as { x: number; y: number }) },
            sledPos: { ...(layout.sleds[i] as { x: number; y: number }) },
          }),
        );
      }
      const state = makeState(bodies, presentsForLoop(layout));
      state.scores.set(1, 50);
      const personas = [PERSONAS[0], ...PERSONAS.slice(3)] as Persona[];
      const claims = new Map<number, number>();
      const brains = new Map(bodies.map((b, i) => [b.id, createBotBrain(personas[i] as Persona, rng, claims)]));
      let worst = 0;
      drive(state, brains, LOOP_SEC, (s) => {
        const n = s.bodies.filter((b) => b.kind === 'bot' && b.tug?.targetId === 1).length;
        worst = Math.max(worst, n);
        if (n > 0) tugsOnHuman++;
      });
      expect(worst, `seed ${seed}`).toBeLessThanOrEqual(2);
    }
    expect(tugsOnHuman).toBeGreaterThan(0);
  });

  it('has at least six plain elf personas with distinct names', () => {
    expect(PERSONAS.length).toBeGreaterThanOrEqual(6);
    expect(new Set(PERSONAS.map((p) => p.name)).size).toBe(PERSONAS.length);
    for (const p of PERSONAS) {
      expect(p.name).toMatch(/^[A-Z][a-z]{2,7}$/);
      for (const v of [p.greed, p.caution, p.bully]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });
});

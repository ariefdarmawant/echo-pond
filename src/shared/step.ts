import {
  ACCEL_PX_S2,
  BODY_MASS,
  CELL_PX,
  FLING_BLAME_SEC,
  FLING_MAX,
  FRICTION_PER_SEC,
  GOLD_VALUE,
  GRID_H,
  GRID_W,
  MAX_SPEED_PX_S,
  PRESENT_MASS,
  SCOOP_REACH_PX,
  SLED_RADIUS_PX,
  TUG_FULL_SEC,
  TUG_LOAD,
  TUG_REACH,
} from './constants.ts';
import { IceStage, applyLoad, cellOf, loadRate, stageAt, stepIce } from './ice.ts';
import type { Ice } from './ice.ts';
import type { Body, Input, PondEvent, Present } from './types.ts';

export interface PondState {
  /** Seconds since the set started. */
  t: number;
  ice: Ice;
  bodies: Body[];
  presents: Present[];
  events: PondEvent[];
  /** Banked points keyed by body id. */
  scores: Map<number, number>;
}

const POND_W = GRID_W * CELL_PX;
const POND_H = GRID_H * CELL_PX;
const NEIGHBOURS: readonly (readonly [number, number])[] = [
  [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1],
];

function axis(v: number): number {
  return Number.isNaN(v) ? 0 : Math.max(-1, Math.min(1, v));
}

/** Movement only: one body's skating for one step. The client predicts its own body with exactly this. */
export function skate(body: Body, input: Input | undefined, dt: number): void {
  const accel = ACCEL_PX_S2 / (1 + body.stack * PRESENT_MASS);
  const drag = Math.exp(-FRICTION_PER_SEC * dt);
  let vx = (body.vel.x + axis(input?.ax ?? 0) * accel * dt) * drag;
  let vy = (body.vel.y + axis(input?.ay ?? 0) * accel * dt) * drag;
  // Input cannot push a body past MAX_SPEED, but a fling above it is kept and decays by drag.
  const cap = Math.max(MAX_SPEED_PX_S, Math.hypot(body.vel.x, body.vel.y) * drag);
  const speed = Math.hypot(vx, vy);
  if (speed > cap) {
    vx *= cap / speed;
    vy *= cap / speed;
  }
  let x = body.pos.x + vx * dt;
  let y = body.pos.y + vy * dt;
  if (x < 0 || x > POND_W) {
    x = Math.min(POND_W, Math.max(0, x));
    vx = 0;
  }
  if (y < 0 || y > POND_H) {
    y = Math.min(POND_H, Math.max(0, y));
    vy = 0;
  }
  body.vel.x = vx;
  body.vel.y = vy;
  body.pos.x = x;
  body.pos.y = y;
}

function scoop(state: PondState, body: Body): void {
  for (const p of state.presents) {
    if (p.state !== 'ice') continue;
    if (Math.hypot(p.pos.x - body.pos.x, p.pos.y - body.pos.y) > SCOOP_REACH_PX) continue;
    p.state = 'carried';
    p.carrierId = body.id;
    body.stack += 1;
    if (p.value === GOLD_VALUE) body.gold = true;
    state.events.push({ t: state.t, kind: 'scoop', bodyId: body.id, value: p.value, presentId: p.id });
  }
}

function deliver(state: PondState, body: Body): void {
  if (body.stack === 0) return;
  if (Math.hypot(body.sledPos.x - body.pos.x, body.sledPos.y - body.pos.y) > SLED_RADIUS_PX) return;
  // Gold counts GOLD_VALUE instead of 1; stack counts it once already.
  const points = body.stack + (body.gold ? GOLD_VALUE - 1 : 0);
  state.scores.set(body.id, (state.scores.get(body.id) ?? 0) + points);
  for (const p of state.presents) {
    if (p.state === 'carried' && p.carrierId === body.id) {
      p.state = 'banked';
      delete p.carrierId;
    }
  }
  body.stack = 0;
  body.gold = false;
  state.events.push({ t: state.t, kind: 'deliver', bodyId: body.id, value: points });
}

/** Cell centres around `cell`, in-bounds and not holes; falls back to any in-bounds neighbour. */
function spillSpots(ice: Ice, cell: number): { x: number; y: number }[] {
  const col = cell % GRID_W;
  const row = Math.floor(cell / GRID_W);
  const inBounds: { x: number; y: number; open: boolean }[] = [];
  for (const [dc, dr] of NEIGHBOURS) {
    const c = col + dc;
    const r = row + dr;
    if (c < 0 || c >= GRID_W || r < 0 || r >= GRID_H) continue;
    inBounds.push({
      x: (c + 0.5) * CELL_PX,
      y: (r + 0.5) * CELL_PX,
      open: stageAt(ice, r * GRID_W + c) !== IceStage.Hole,
    });
  }
  const open = inBounds.filter((s) => s.open);
  return open.length > 0 ? open : inBounds;
}

function fall(state: PondState, body: Body, cell: number): void {
  body.alive = false;
  body.vel.x = 0;
  body.vel.y = 0;
  const flung = body.lastFlungBy;
  const blamed = flung !== undefined && state.t - flung.t <= FLING_BLAME_SEC;
  // value: how many presents spill (body.stack is the source of truth, see below).
  const event: PondEvent = { t: state.t, kind: 'fall', bodyId: body.id, cell, value: body.stack };
  if (blamed) event.byId = flung.id;
  state.events.push(event);
  delete body.lastFlungBy;
  body.tug = null;

  const carried = state.presents.filter((p) => p.state === 'carried' && p.carrierId === body.id);
  // stack and gold are the source of truth; mint any present the list lacks so nothing is lost.
  let nextId = state.presents.reduce((m, p) => Math.max(m, p.id), 0) + 1;
  while (carried.length < body.stack) {
    const needsGold = body.gold && !carried.some((p) => p.value === GOLD_VALUE);
    const minted: Present = {
      id: nextId++,
      pos: { x: body.pos.x, y: body.pos.y },
      value: needsGold ? GOLD_VALUE : 1,
      state: 'carried',
      landAt: state.t,
    };
    state.presents.push(minted);
    carried.push(minted);
  }

  const spots = spillSpots(state.ice, cell);
  carried.forEach((p, i) => {
    const spot = spots[i % spots.length] ?? { x: body.pos.x, y: body.pos.y };
    p.pos = { x: spot.x, y: spot.y };
    p.state = 'ice';
    delete p.carrierId;
  });
  body.stack = 0;
  body.gold = false;
}

/** Fraction of a full fling the body's current tug has built, in [0, 1]; 0 when not tugging. */
export function tugTension(body: Body, t: number): number {
  if (body.tug === null) return 0;
  return Math.min(1, Math.max(0, (t - body.tug.startedAt) / TUG_FULL_SEC));
}

function tugTarget(state: PondState, tugger: Body): Body | undefined {
  if (tugger.tug === null) return undefined;
  const id = tugger.tug.targetId;
  return state.bodies.find((b) => b.id === id);
}

/** Whether `other` can be tugged by `tugger` right now: alive, laden, another body, within TUG_REACH. */
function tuggable(tugger: Body, other: Body): boolean {
  return (
    other !== tugger &&
    other.alive &&
    other.stack > 0 &&
    Math.hypot(other.pos.x - tugger.pos.x, other.pos.y - tugger.pos.y) <= TUG_REACH
  );
}

/** Nearest other live body carrying presents within TUG_REACH, if any. */
export function findTugTarget(state: PondState, tugger: Body): Body | undefined {
  let best: Body | undefined;
  let bestDist = Infinity;
  for (const other of state.bodies) {
    if (!tuggable(tugger, other)) continue;
    const d = Math.hypot(other.pos.x - tugger.pos.x, other.pos.y - tugger.pos.y);
    if (d > bestDist) continue;
    best = other;
    bestDist = d;
  }
  return best;
}

function release(state: PondState, tugger: Body, target: Body): void {
  const dx = target.pos.x - tugger.pos.x;
  const dy = target.pos.y - tugger.pos.y;
  const dist = Math.hypot(dx, dy);
  const speed = FLING_MAX * tugTension(tugger, state.t);
  // Coincident bodies have no "away"; fling along +x so the result stays deterministic.
  target.vel.x += dist > 0 ? (dx / dist) * speed : speed;
  target.vel.y += dist > 0 ? (dy / dist) * speed : 0;
  target.lastFlungBy = { id: tugger.id, t: state.t };
  state.events.push({ t: state.t, kind: 'release', bodyId: tugger.id, byId: target.id });
}

/**
 * Starts, breaks and releases tugs. Event convention: for 'grab' and 'release', bodyId is the
 * tugger and byId is the target. A tug breaks (no fling, no event) when the target is gone,
 * empty, dead or beyond TUG_REACH * 1.5.
 */
function tugs(state: PondState, inputs: Map<number, Input>): void {
  for (const body of state.bodies) {
    if (!body.alive) {
      body.tug = null;
      continue;
    }
    const holding = inputs.get(body.id)?.grab === true;
    if (body.tug !== null) {
      const target = tugTarget(state, body);
      const intact =
        target !== undefined &&
        target.alive &&
        target.stack > 0 &&
        Math.hypot(target.pos.x - body.pos.x, target.pos.y - body.pos.y) <= TUG_REACH * 1.5;
      if (!intact) body.tug = null;
      else if (!holding) {
        release(state, body, target);
        body.tug = null;
      }
    } else if (holding) {
      const wanted = inputs.get(body.id)?.grabTarget;
      let target: Body | undefined;
      if (wanted === undefined) target = findTugTarget(state, body);
      else {
        const bound = state.bodies.find((b) => b.id === wanted);
        target = bound !== undefined && tuggable(body, bound) ? bound : undefined;
      }
      if (target === undefined) continue;
      body.tug = { targetId: target.id, startedAt: state.t };
      state.events.push({ t: state.t, kind: 'grab', bodyId: body.id, byId: target.id });
    }
  }
}

/** Advances the pond by `dt` seconds: skate, scoop, deliver, tug, load the ice, then drop bodies through new holes. */
export function step(state: PondState, inputs: Map<number, Input>, dt: number): void {
  const mass = new Map<number, number>();
  for (const body of state.bodies) {
    if (!body.alive) continue;
    skate(body, inputs.get(body.id), dt);
    scoop(state, body);
    deliver(state, body);
    const cell = cellOf(body.pos);
    mass.set(cell, (mass.get(cell) ?? 0) + BODY_MASS + body.stack * PRESENT_MASS);
  }
  tugs(state, inputs);
  for (const body of state.bodies) {
    const target = tugTarget(state, body);
    if (!body.alive || target === undefined) continue;
    for (const b of [body, target]) {
      const cell = cellOf(b.pos);
      mass.set(cell, (mass.get(cell) ?? 0) + TUG_LOAD);
    }
  }
  for (const [cell, m] of mass) applyLoad(state.ice, cell, loadRate(m), dt);

  state.t += dt;
  stepIce(state.ice, state.t);

  for (const body of state.bodies) {
    if (!body.alive) continue;
    const cell = cellOf(body.pos);
    if (stageAt(state.ice, cell) === IceStage.Hole) fall(state, body, cell);
  }
}

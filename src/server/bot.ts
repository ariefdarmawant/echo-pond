import {
  BOT_PERCEPTION_MS,
  CELL_PX,
  GRID_H,
  GRID_W,
  MAX_SPEED_PX_S,
  SCOOP_REACH_PX,
  TUG_REACH,
} from '../shared/constants.ts';
import { IceStage, cellOf, stageAt } from '../shared/ice.ts';
import { tugTension } from '../shared/step.ts';
import type { PondState } from '../shared/step.ts';
import type { Body, Input, Vec } from '../shared/types.ts';

/*
 * Bots are a small utility AI, not a script. Each brain thinks every 120-320 ms (reaction jitter),
 * keeps its goal until it stops making sense, and steers every tick. It reads the world through a
 * DelayedView (BOT_PERCEPTION_MS old) but steers from its own live body, which it knows exactly.
 * A little human-shaped error is mixed in: it sometimes picks the second-best present, hesitates
 * for a moment, and wobbles off the straight line. All randomness comes from the injected rng.
 */

export interface Persona {
  name: string;
  /** 0..1: how many presents it carries before banking, and how much it values gold. */
  greed: number;
  /** 0..1: how hard it steers around cracked ice. */
  caution: number;
  /** 0..1: how readily it tugs someone laden, and how hard it goes after the score leader. */
  bully: number;
}

export const PERSONAS: Persona[] = [
  { name: 'Gus', greed: 0.85, caution: 0.2, bully: 0.6 },
  { name: 'Clem', greed: 0.4, caution: 0.8, bully: 0.15 },
  { name: 'Bea', greed: 0.6, caution: 0.5, bully: 0.35 },
  { name: 'Pip', greed: 0.7, caution: 0.3, bully: 0.75 },
  { name: 'Moss', greed: 0.3, caution: 0.7, bully: 0.5 },
  { name: 'Wren', greed: 0.5, caution: 0.4, bully: 0.9 },
  { name: 'Fen', greed: 0.95, caution: 0.1, bully: 0.25 },
  { name: 'Tilly', greed: 0.2, caution: 0.9, bully: 0.05 },
];

/** Presents a persona carries before it heads for its sled: 2 for the least greedy, 7 for the most. */
export function stackLimit(persona: Persona): number {
  return 2 + Math.round(persona.greed * 5);
}

/*
 * A DelayedView holds deep copies of recent pond states and hands back the one a bot would
 * perceive. Only about a second is kept; the clock restarting (a new set) clears the history.
 */
const HISTORY_SEC = 1;

interface Snapshot {
  t: number;
  state: PondState;
}

export class DelayedView {
  private snaps: Snapshot[] = [];

  push(t: number, s: PondState): void {
    const last = this.snaps[this.snaps.length - 1];
    if (last !== undefined && t < last.t) this.snaps = [];
    // Events are an unbounded log bots never read; leave them out of the copy.
    this.snaps.push({ t, state: structuredClone({ ...s, events: [] }) });
    let drop = 0;
    while (drop < this.snaps.length - 1 && (this.snaps[drop] as Snapshot).t < t - HISTORY_SEC) drop++;
    if (drop > 0) this.snaps.splice(0, drop);
  }

  /** The newest snapshot at or before `t - BOT_PERCEPTION_MS`, or the oldest if none is that old yet. */
  at(t: number): PondState {
    const oldest = this.snaps[0];
    if (oldest === undefined) throw new Error('DelayedView.at called before any push');
    const cutoff = t - BOT_PERCEPTION_MS / 1000;
    let seen = oldest;
    for (const snap of this.snaps) {
      if (snap.t > cutoff) break;
      seen = snap;
    }
    return seen.state;
  }
}

const POND_W = GRID_W * CELL_PX;
const POND_H = GRID_H * CELL_PX;
const HEADINGS = 24;
const LOOKAHEAD_PX = [8, 16, 28, 42, 56];
/** Whisker offsets (px, sideways) sampled at each lookahead distance, so a bot keeps a body-width clear of cracked ice. */
const WHISKERS_PX = [-8, 0, 8];
const THINK_MIN_SEC = 0.12;
const THINK_JITTER_SEC = 0.2;
/** Gaps in a bot's motion longer than this trigger a forced wander (the test bound is 2 s). */
const STUCK_SEC = 1;
const STUCK_PX = 6;
const CHASE_RANGE_PX = 170;
const DETOUR_START = 0.5;
const DETOUR_SLACK = 0.35;
const DETOUR_STICK = 0.8;
const DETOUR_SEC = 1.2;
const NEAR_VICTIM_PX = 60;
const CHASE_GIVE_UP_SEC = 3;
const GRAB_PATIENCE_SEC = 0.8;
const TUG_THRESHOLD_MIN = 0.75;
const TUG_THRESHOLD_SPAN = 0.15;
const MISJUDGE_CHANCE = 0.08;
const HESITATE_CHANCE = 0.03;

type Goal =
  | { kind: 'present'; id: number; until: number }
  | { kind: 'sled' }
  | { kind: 'chase'; id: number; until: number }
  | { kind: 'wander'; pos: Vec; until: number };

interface TugIntent {
  targetId: number;
  since: number;
  threshold: number;
  started: boolean;
}

/** Seconds after a fling during which nobody lines the same body up again. */
const FLUNG_GRACE_SEC = 2;

const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);

/** Per-sample steering penalty for standing on ice of this stage; caution scales how much it matters. */
function icePenalty(stage: IceStage, caution: number): number {
  if (stage === IceStage.Hole) return 3;
  if (stage === IceStage.Sagging) return 0.4 + 0.6 * caution;
  if (stage === IceStage.Grey) return 0.05 + 0.7 * caution;
  return 0;
}

/*
 * `claims` maps a body id to the id of the bot currently tugging or about to tug it. The view is
 * BOT_PERCEPTION_MS old, so bots could not otherwise see each other's tugs start; a pond shares one
 * Map across its brains so two bots never line up the same body inside that window.
 */
export function createBotBrain(
  persona: Persona,
  rng: () => number,
  claims: Map<number, number> = new Map(),
): { input(view: PondState, me: Body, t: number): Input } {
  const limit = stackLimit(persona);
  let seq = 0;
  let myId = -1;
  let goal: Goal | null = null;
  let nextThink = 0;
  let hesitateUntil = 0;
  let forceWanderUntil = 0;
  let tugReadyAt = 0;
  let intent: TugIntent | null = null;
  let heading = -1;
  let detourSide = 0;
  let detourUntil = 0;
  let wobble = 0;
  let anchor: Vec | null = null;
  let anchorT = 0;

  const randomSpot = (): Vec => ({
    x: 48 + rng() * (POND_W - 96),
    y: 48 + rng() * (POND_H - 96),
  });

  function endTug(t: number): void {
    if (intent !== null && claims.get(intent.targetId) === myId) claims.delete(intent.targetId);
    intent = null;
    tugReadyAt = t + 2.5 + rng() * 3;
    goal = null;
  }

  /** Picks a heading near the straight line to `target` that steps off cracked ice, and a speed that settles on it. */
  function steer(view: PondState, me: Body, target: Vec, stopRadius: number, t: number): { ax: number; ay: number } {
    const dx = target.x - me.pos.x;
    const dy = target.y - me.pos.y;
    const d = Math.hypot(dx, dy);
    if (d < 1) return { ax: 0, ay: 0 };
    const want = Math.atan2(dy, dx) + wobble;
    let best = 0;
    let bestScore = -Infinity;
    for (let k = 0; k < HEADINGS; k++) {
      const ang = (k / HEADINGS) * Math.PI * 2;
      const hx = Math.cos(ang);
      const hy = Math.sin(ang);
      const dev = Math.atan2(Math.sin(ang - want), Math.cos(ang - want));
      let score = Math.cos(dev) + (k === heading ? 0.05 : 0);
      // Once a detour round cracked ice has started, keep to its side instead of dithering at the edge.
      if (detourSide !== 0 && t < detourUntil && dev * detourSide < -DETOUR_SLACK) score -= DETOUR_STICK;
      for (const reach of LOOKAHEAD_PX) {
        for (const side of WHISKERS_PX) {
          const p = { x: me.pos.x + hx * reach - hy * side, y: me.pos.y + hy * reach + hx * side };
          score -= icePenalty(stageAt(view.ice, cellOf(p)), persona.caution) / WHISKERS_PX.length;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = k;
      }
    }
    heading = best;
    const ang = (best / HEADINGS) * Math.PI * 2;
    const bestDev = Math.atan2(Math.sin(ang - want), Math.cos(ang - want));
    if (Math.abs(bestDev) > DETOUR_START) {
      detourSide = Math.sign(bestDev);
      detourUntil = t + DETOUR_SEC;
    } else if (Math.abs(bestDev) < DETOUR_SLACK) {
      detourSide = 0;
    }
    const speed = Math.min(MAX_SPEED_PX_S, Math.max(0, d - stopRadius) * 4);
    const ax = (Math.cos(ang) * speed - me.vel.x) / 30;
    const ay = (Math.sin(ang) * speed - me.vel.y) / 30;
    return { ax: Math.max(-1, Math.min(1, ax)), ay: Math.max(-1, Math.min(1, ay)) };
  }

  /** Presents worth walking to, best first. Skips ones I am already standing on (the view lags my scoops). */
  function rankPresents(view: PondState, me: Body): number[] {
    const ranked: { id: number; utility: number }[] = [];
    for (const p of view.presents) {
      if (p.state !== 'ice') continue;
      const d = dist(p.pos, me.pos);
      if (d <= SCOOP_REACH_PX + 1) continue;
      const stage = stageAt(view.ice, cellOf(p.pos));
      let risk = 1;
      if (stage === IceStage.Hole) continue;
      if (stage === IceStage.Sagging) {
        if (persona.caution > 0.2) continue;
        risk = 0.3;
      } else if (stage === IceStage.Grey) risk = 1 - 0.85 * persona.caution;
      const weight = p.value === 5 ? 1 + persona.greed * 4 : 1;
      ranked.push({ id: p.id, utility: (weight * risk) / (d + 30) });
    }
    ranked.sort((a, b) => b.utility - a.utility);
    return ranked.map((r) => r.id);
  }

  /** Laden, alive, not already in someone else's grip, and not just flung: fair game for a tug. */
  function fairGame(view: PondState, me: Body, b: Body, t: number): boolean {
    if (b.id === me.id || !b.alive || b.stack === 0) return false;
    const claimedBy = claims.get(b.id);
    if (claimedBy !== undefined && claimedBy !== me.id) return false;
    if (view.bodies.some((o) => o.id !== me.id && o.alive && o.tug?.targetId === b.id)) return false;
    return b.lastFlungBy === undefined || t - b.lastFlungBy.t >= FLUNG_GRACE_SEC;
  }

  /** Who to go after: the score leader if laden and in range, else the nearest laden body close by. */
  function pickVictim(view: PondState, me: Body, t: number): number | null {
    let leader: Body | undefined;
    let leaderScore = 0;
    for (const b of view.bodies) {
      if (b.id === me.id || !b.alive) continue;
      const score = view.scores.get(b.id) ?? 0;
      if (score > leaderScore) {
        leader = b;
        leaderScore = score;
      }
    }
    if (leader !== undefined && fairGame(view, me, leader, t) && dist(leader.pos, me.pos) <= CHASE_RANGE_PX && me.stack < limit) {
      if (rng() < persona.bully) return leader.id;
      return null;
    }
    let near: Body | undefined;
    let nearDist = NEAR_VICTIM_PX;
    for (const b of view.bodies) {
      if (!fairGame(view, me, b, t)) continue;
      const d = dist(b.pos, me.pos);
      if (d < nearDist) {
        near = b;
        nearDist = d;
      }
    }
    if (near !== undefined && rng() < persona.bully) return near.id;
    return null;
  }

  function goalStillValid(view: PondState, me: Body, t: number): boolean {
    if (goal === null) return false;
    if (goal.kind === 'sled') return me.stack > 0;
    if (goal.kind === 'wander') return t < goal.until && dist(goal.pos, me.pos) > 12;
    if (goal.kind === 'chase') {
      const id = goal.id;
      const b = view.bodies.find((o) => o.id === id);
      return b !== undefined && fairGame(view, me, b, t) && t < goal.until;
    }
    const id = goal.id;
    const p = view.presents.find((o) => o.id === id);
    return p !== undefined && p.state === 'ice' && dist(p.pos, me.pos) > SCOOP_REACH_PX + 1 && t < goal.until;
  }

  function think(view: PondState, me: Body, t: number): void {
    nextThink = t + THINK_MIN_SEC + rng() * THINK_JITTER_SEC;
    wobble = (rng() - 0.5) * 0.25;
    if (rng() < HESITATE_CHANCE) hesitateUntil = t + 0.25 + rng() * 0.35;
    if (t < forceWanderUntil) return;

    if (me.stack >= limit) {
      goal = { kind: 'sled' };
      return;
    }
    if ((goal === null || goal.kind !== 'chase') && t >= tugReadyAt) {
      const victim = pickVictim(view, me, t);
      if (victim !== null) {
        goal = { kind: 'chase', id: victim, until: t + CHASE_GIVE_UP_SEC };
        return;
      }
    }
    const valid = goalStillValid(view, me, t);
    // Wandering is the fallback: any present or a stack worth banking beats it.
    if (valid && goal !== null && goal.kind !== 'wander') return;

    const ranked = rankPresents(view, me);
    if (ranked.length > 0) {
      const pickSecond = ranked.length > 1 && rng() < MISJUDGE_CHANCE;
      goal = { kind: 'present', id: ranked[pickSecond ? 1 : 0] as number, until: t + 4 };
    } else if (me.stack > 0) {
      goal = { kind: 'sled' };
    } else if (!valid) {
      goal = { kind: 'wander', pos: randomSpot(), until: t + 2.5 };
    }
  }

  function idle(): Input {
    return { seq, ax: 0, ay: 0, grab: false };
  }

  return {
    input(view, me, t) {
      seq += 1;
      myId = me.id;
      if (!me.alive) {
        if (intent !== null) endTug(t);
        goal = null;
        return idle();
      }

      // Stuck guard: barely moved for STUCK_SEC means pick somewhere new to go.
      const tugging = intent !== null || me.tug !== null;
      if (anchor === null || dist(anchor, me.pos) > STUCK_PX || tugging) {
        anchor = { x: me.pos.x, y: me.pos.y };
        anchorT = t;
      } else if (t - anchorT > STUCK_SEC) {
        goal = { kind: 'wander', pos: randomSpot(), until: t + 1.5 };
        forceWanderUntil = t + 1.5;
        hesitateUntil = 0;
        anchor = { x: me.pos.x, y: me.pos.y };
        anchorT = t;
      }

      // A tug in progress is managed every tick, not on the think clock, so the release is on time.
      if (intent !== null) {
        const wanted = intent.targetId;
        const target = view.bodies.find((b) => b.id === wanted);
        if (me.tug !== null) {
          intent.started = true;
          if (tugTension(me, t) >= intent.threshold) {
            endTug(t);
            return idle();
          }
        } else if (intent.started || t - intent.since > GRAB_PATIENCE_SEC) {
          endTug(t);
        }
        if (intent !== null) {
          const hold = target !== undefined ? steer(view, me, target.pos, TUG_REACH * 0.5, t) : { ax: 0, ay: 0 };
          return { seq, ax: hold.ax, ay: hold.ay, grab: true, grabTarget: wanted };
        }
      }

      if (t >= nextThink) think(view, me, t);
      if (t < hesitateUntil) return idle();
      if (goal === null) return idle();

      if (goal.kind === 'chase') {
        const id = goal.id;
        const target = view.bodies.find((b) => b.id === id);
        if (target === undefined || !fairGame(view, me, target, t) || t >= goal.until) {
          tugReadyAt = t + 1.5;
          goal = null;
          return idle();
        }
        if (dist(target.pos, me.pos) <= TUG_REACH * 0.8) {
          intent = {
            targetId: id,
            since: t,
            threshold: TUG_THRESHOLD_MIN + TUG_THRESHOLD_SPAN * rng(),
            started: false,
          };
          claims.set(id, me.id);
          return { seq, ax: 0, ay: 0, grab: true, grabTarget: id };
        }
        const a = steer(view, me, target.pos, TUG_REACH * 0.5, t);
        return { seq, ax: a.ax, ay: a.ay, grab: false };
      }

      let aim: Vec;
      let stop = 0;
      if (goal.kind === 'sled') aim = me.sledPos;
      else if (goal.kind === 'wander') aim = goal.pos;
      else {
        const id = goal.id;
        const p = view.presents.find((o) => o.id === id);
        if (p === undefined) {
          goal = null;
          return idle();
        }
        aim = p.pos;
      }
      if (goal.kind === 'wander') stop = 8;
      const a = steer(view, me, aim, stop, t);
      return { seq, ax: a.ax, ay: a.ay, grab: false };
    },
  };
}

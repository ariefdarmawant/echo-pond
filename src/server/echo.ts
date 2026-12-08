import {
  CELL_PX,
  ECHO_LOOKAHEAD_SEC,
  LOOP_SEC,
  MAX_SPEED_PX_S,
  RECORD_HZ,
  SCOOP_REACH_PX,
  SLED_RADIUS_PX,
  TUG_REACH,
} from '../shared/constants.ts';
import { findTugTarget } from '../shared/step.ts';
import type { PondState } from '../shared/step.ts';
import type { Body, Input, RecordedEvent, Recording, Vec } from '../shared/types.ts';

/*
 * Recording and replay of one body's loop. Pure sim code: no network, no storage.
 *
 * Frame i of a recording is the body's position at i / RECORD_HZ loop seconds, stored as x,y in
 * quarter pixels. Event times are loop-relative seconds. Replay per tick: dueEvents ->
 * applyEchoEvent -> echoInput -> step, so an echo moves and acts through the same physics as
 * everyone else; only its input source differs.
 */

const MAX_FRAMES = LOOP_SEC * RECORD_HZ;
const QUARTER = 4;
const EPS = 1e-6;

export type RecordingMeta = Omit<Recording, 'frames' | 'events'>;

export class Recorder {
  private readonly frames: number[] = [];
  private readonly events: RecordedEvent[] = [];

  readonly bodyId: number;

  constructor(bodyId: number) {
    this.bodyId = bodyId;
  }

  /**
   * Call every sim tick with loop-relative seconds. Frames are time-aligned: frame k is written
   * once t reaches k / RECORD_HZ, and a late call repeats the last position rather than shifting
   * later frames earlier. Capped at one full loop.
   */
  sample(t: number, body: Body): void {
    const due = Math.min(MAX_FRAMES, Math.floor(t * RECORD_HZ + EPS) + 1);
    const x = Math.round(body.pos.x * QUARTER);
    const y = Math.round(body.pos.y * QUARTER);
    while (this.frames.length < due * 2) this.frames.push(x, y);
  }

  event(e: RecordedEvent): void {
    this.events.push({ ...e });
  }

  finish(meta: RecordingMeta): Recording {
    return { ...meta, frames: Int16Array.from(this.frames), events: [...this.events] };
  }
}

/** Recorded position at loop time `t`, linearly interpolated and clamped to the recording; null if empty. */
export function recordedPosition(rec: Recording, t: number): Vec | null {
  const n = rec.frames.length >> 1;
  if (n === 0) return null;
  const f = Math.min(n - 1, Math.max(0, t * RECORD_HZ));
  const i = Math.floor(f);
  const j = Math.min(n - 1, i + 1);
  const k = f - i;
  const at = (idx: number, off: number): number => (rec.frames[2 * idx + off] ?? 0) / QUARTER;
  return {
    x: at(i, 0) + (at(j, 0) - at(i, 0)) * k,
    y: at(i, 1) + (at(j, 1) - at(i, 1)) * k,
  };
}

/** A run that skated less than this in total, and did nothing, is someone who was not playing. */
const PLAY_PATH_PX = 4 * CELL_PX;

/**
 * The run shows play: a scoop, grab or delivery, or at least PLAY_PATH_PX of skating in total.
 * A forgotten or hidden tab records a statue; the pool must not fill with those.
 */
export function showsPlay(rec: Recording): boolean {
  if (rec.events.some((e) => e.kind === 'scoop' || e.kind === 'grab' || e.kind === 'deliver')) return true;
  const f = rec.frames;
  let path = 0;
  for (let i = 2; i + 1 < f.length; i += 2) {
    path += Math.hypot(((f[i] as number) - (f[i - 2] as number)) / QUARTER, ((f[i + 1] as number) - (f[i - 1] as number)) / QUARTER);
    if (path >= PLAY_PATH_PX) return true;
  }
  return false;
}

/** Velocity gain toward the aim point (1/s), and the velocity error (px/s) that saturates the input. */
const POS_GAIN = 4;
const VEL_SATURATE = 60;

function clamp1(v: number): number {
  return Math.max(-1, Math.min(1, v));
}

/*
 * Grab intent per echo body. step() starts a tug when `grab` is held and releases when it drops,
 * and Input is all echoInput can return, so applyEchoEvent leaves the intent here. 'fresh' is
 * held for exactly one echoInput; after that the hold continues only while a tug exists, so a
 * grab that step() did not turn into a tug cannot linger and start an unrecorded one later.
 */
const grabIntent = new WeakMap<Body, { phase: 'fresh' | 'held'; targetId: number }>();

/**
 * Input that steers `body` toward its recorded position at t + ECHO_LOOKAHEAD_SEC. The aim
 * velocity is the recorded velocity plus a pull toward the aim point, so a knocked echo
 * recovers instead of trailing. Output is clamped to [-1, 1]; no teleporting.
 */
export function echoInput(body: Body, rec: Recording, t: number): Input {
  const neutral: Input = { seq: 0, ax: 0, ay: 0, grab: false };
  if (!body.alive) {
    grabIntent.delete(body);
    return neutral;
  }
  const aim = recordedPosition(rec, t + ECHO_LOOKAHEAD_SEC);
  const next = recordedPosition(rec, t + ECHO_LOOKAHEAD_SEC + 1 / RECORD_HZ);
  if (aim === null || next === null) return neutral;
  const vref = { x: (next.x - aim.x) * RECORD_HZ, y: (next.y - aim.y) * RECORD_HZ };
  const want = (a: number, p: number, vr: number, v: number): number => {
    const vdes = Math.max(-MAX_SPEED_PX_S, Math.min(MAX_SPEED_PX_S, vr + POS_GAIN * (a - p)));
    return clamp1((vdes - v) / VEL_SATURATE);
  };
  const intent = grabIntent.get(body);
  let grab = false;
  let grabTarget: number | undefined;
  if (intent?.phase === 'fresh') {
    grab = true;
    grabTarget = intent.targetId;
    grabIntent.set(body, { phase: 'held', targetId: intent.targetId });
  } else if (intent?.phase === 'held') {
    grab = body.tug !== null;
    if (!grab) grabIntent.delete(body);
  }
  return {
    seq: 0,
    ax: want(aim.x, body.pos.x, vref.x, body.vel.x),
    ay: want(aim.y, body.pos.y, vref.y, body.vel.y),
    grab,
    ...(grabTarget !== undefined ? { grabTarget } : {}),
  };
}

/** Events with prevT < t_event <= t. Pass prevT = -1 on the first tick so an event at t = 0 is not lost. */
export function dueEvents(rec: Recording, prevT: number, t: number): RecordedEvent[] {
  return rec.events.filter((e) => e.t > prevT && e.t <= t);
}

function reach(a: Vec, b: Vec): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Body that a recorded grab names: the live body in the recorded seat. */
function seatBody(state: PondState, ev: RecordedEvent): Body | undefined {
  return state.bodies.find((b) => b.seat === ev.seat && b.alive);
}

function feasible(state: PondState, body: Body, ev: RecordedEvent): boolean {
  switch (ev.kind) {
    case 'scoop': {
      const p = state.presents.find((q) => q.id === ev.presentId);
      return p !== undefined && p.state === 'ice' && reach(p.pos, body.pos) <= SCOOP_REACH_PX;
    }
    case 'deliver':
      return body.stack > 0 && reach(body.sledPos, body.pos) <= SLED_RADIUS_PX;
    case 'grab': {
      if (body.tug !== null) return false;
      // Pre-check only: the binding to this seat's body is done by Input.grabTarget in step().
      const target = seatBody(state, ev);
      return target !== undefined && findTugTarget(state, body) === target;
    }
    case 'release':
      return body.tug !== null;
  }
}

/**
 * Plays one recorded action at the current moment. 'fired' means the preconditions hold and
 * the echo is set up so the next step() performs it: scoop and deliver are done by step()
 * itself when in reach, grab and release set the echo's hold for the next echoInput. A grab
 * is bound to the recorded seat's body through Input.grabTarget, so step() can only ever tug
 * that body (if it is still eligible when the tug starts, after skating); it never falls back
 * to a nearer laden body. The pre-check here only lets obviously impossible grabs mime.
 * Otherwise the echo mimes: a 'mime' event
 * with `mimeOf` set to the recorded kind is pushed and nothing else changes, so a mime can
 * never touch scores, stacks or presents. A fallen echo does nothing and pushes no event
 * (returns 'mimed' only to satisfy the type; no mime is announced).
 */
export function applyEchoEvent(state: PondState, body: Body, ev: RecordedEvent): 'fired' | 'mimed' {
  if (!body.alive) return 'mimed';
  if (!feasible(state, body, ev)) {
    state.events.push({ t: state.t, kind: 'mime', bodyId: body.id, mimeOf: ev.kind });
    return 'mimed';
  }
  if (ev.kind === 'grab') {
    const target = seatBody(state, ev);
    if (target !== undefined) grabIntent.set(body, { phase: 'fresh', targetId: target.id });
  }
  else if (ev.kind === 'release') grabIntent.delete(body);
  return 'fired';
}

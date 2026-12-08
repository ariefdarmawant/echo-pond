import { quantizeAxis } from '../shared/codec.ts';
import type { PondSnapshot, PondSnapshotBody } from '../shared/codec.ts';
import { CELL_PX, GRID_H, GRID_W, SIM_HZ } from '../shared/constants.ts';
import { skate } from '../shared/step.ts';
import type { Body, Input, Vec } from '../shared/types.ts';

/*
 * Client-side prediction for your own body only. Each local sim step skates the body with the
 * current input, exactly as the server's shared step does, and remembers that input. Every
 * snapshot rewinds to the server's body and replays the inputs the server has not acked yet.
 * Ice, falls, tugs, scoring and every other body are never predicted: they come from the server.
 *
 * Inputs: the server holds the latest input until the next one, and acks by seq. While you steer,
 * grab or move, every step sends a new seq, so one pending input is one server step and the replay
 * is exact. Standing still with nothing pressed, a 5 Hz heartbeat is enough (replaying a still body
 * any number of steps changes nothing). That is at most SIM_HZ (30) sends a second, under the
 * server's 40 per second. No DOM here.
 */

export type StepFn = (body: Body, input: Input, dt: number) => void;
export type RawInput = Pick<Input, 'ax' | 'ay' | 'grab'>;

/** Movement only, from the shared step. */
export const skateStep: StepFn = (body, input, dt) => skate(body, input, dt);

/** A correction smaller than this is blended out over SMOOTH_MS; a larger one shows at once. */
export const SNAP_PX = 24;
export const SMOOTH_MS = 100;
export const HEARTBEAT_HZ = 5;
/** Below this speed (px/s) with nothing pressed, the body counts as still. */
const STILL_PX_S = 1;
/** Pending inputs kept at most (2 s): past that the server is not listening, so prediction stops growing. */
const MAX_PENDING = SIM_HZ * 2;
const DT = 1 / SIM_HZ;
const STEP_MS = 1000 / SIM_HZ;
const POND_W = GRID_W * CELL_PX;
const POND_H = GRID_H * CELL_PX;

function bodyFrom(b: PondSnapshotBody): Body {
  return {
    id: b.id,
    seat: b.seat,
    kind: 'human',
    name: '',
    pos: { x: b.x, y: b.y },
    vel: { x: b.vx, y: b.vy },
    stack: b.stack,
    gold: b.gold,
    alive: b.alive,
    tug: null,
    sledPos: { x: 0, y: 0 },
  };
}

/** Rewinds to the server's state of body `myId` and replays the inputs it has not acked. Null if the body is not there. */
export function reconcile(server: PondSnapshot, myId: number, pending: Input[], stepFn: StepFn, dt: number = DT): Body | null {
  const mine = server.bodies.find((b) => b.id === myId);
  if (mine === undefined) return null;
  const body = bodyFrom(mine);
  for (const i of pending) if (i.seq > server.ackSeq) stepFn(body, i, dt);
  return body;
}

/** The input as the wire carries it, so "changed" means changed on the server too. */
function quantized(r: RawInput): RawInput {
  return { ax: quantizeAxis(r.ax), ay: quantizeAxis(r.ay), grab: r.grab };
}

const sameInput = (a: RawInput, b: RawInput): boolean => a.ax === b.ax && a.ay === b.ay && a.grab === b.grab;

export class Predictor {
  private body: Body | null = null;
  private myId: number | null = null;
  /** One entry per local step since the last ack, tagged with the seq in effect at that step. */
  private pending: Input[] = [];
  private nextSeq = 1;
  private lastSent: RawInput | null = null;
  private stepsSinceSend = 0;
  private lastStepMs = 0;
  /** Visible correction, blended out linearly from offsetAtMs over SMOOTH_MS. */
  private offset: Vec = { x: 0, y: 0 };
  private offsetAtMs = 0;

  /** One local sim step. Returns the input to send now, or null. */
  tick(raw: RawInput, nowMs: number): Input | null {
    const r = quantized(raw);
    const moving = this.body !== null && Math.hypot(this.body.vel.x, this.body.vel.y) >= STILL_PX_S;
    const active = r.ax !== 0 || r.ay !== 0 || r.grab || moving;
    this.stepsSinceSend++;
    const changed = this.lastSent === null || !sameInput(r, this.lastSent);
    const heartbeat = this.stepsSinceSend >= SIM_HZ / HEARTBEAT_HZ;
    let sent: Input | null = null;
    if (active || changed || heartbeat) {
      sent = { seq: this.nextSeq++, ...r };
      this.lastSent = r;
      this.stepsSinceSend = 0;
    }
    if (this.body !== null) {
      const i: Input = { seq: this.nextSeq - 1, ...r };
      skateStep(this.body, i, DT);
      this.pending.push(i);
      if (this.pending.length > MAX_PENDING) this.pending.splice(0, this.pending.length - MAX_PENDING);
    }
    this.lastStepMs = nowMs;
    return sent;
  }

  /** Reconciles with a snapshot. Prediction runs only during a loop, for your own live body. */
  onSnapshot(s: PondSnapshot, nowMs: number): void {
    // A seat kept across a reload carries the old ack: number above it so new inputs are not taken as acked.
    if (s.ackSeq >= this.nextSeq) {
      this.nextSeq = s.ackSeq + 1;
      this.pending = [];
    }
    this.pending = this.pending.filter((i) => i.seq > s.ackSeq);
    const mine = s.bodies.find((b) => b.role === 'you');
    if (s.phase !== 'loop' || mine === undefined || !mine.alive) {
      this.body = null;
      this.myId = null;
      this.pending = [];
      return;
    }
    const before = this.body !== null && this.myId === mine.id ? this.position(nowMs) : null;
    const next = reconcile(s, mine.id, this.pending, skateStep);
    this.body = next;
    this.myId = mine.id;
    if (before === null || next === null) {
      this.offset = { x: 0, y: 0 };
      return;
    }
    // Keep what is on screen where it is, then blend the difference away.
    const after = this.rawPosition(nowMs);
    const ex = before.x - after.x;
    const ey = before.y - after.y;
    if (Math.hypot(ex, ey) >= SNAP_PX) this.offset = { x: 0, y: 0 };
    else this.offset = { x: ex, y: ey };
    this.offsetAtMs = nowMs;
  }

  /** Where to draw your body now, or null when nothing is predicted (draw the server's view instead). */
  position(nowMs: number): Vec | null {
    if (this.body === null) return null;
    const p = this.rawPosition(nowMs);
    const k = Math.max(0, 1 - (nowMs - this.offsetAtMs) / SMOOTH_MS);
    return { x: p.x + this.offset.x * k, y: p.y + this.offset.y * k };
  }

  /** Forget everything (a dropped or new connection). The seq keeps counting up. */
  reset(): void {
    this.body = null;
    this.myId = null;
    this.pending = [];
    this.lastSent = null;
    this.offset = { x: 0, y: 0 };
  }

  /** Predicted position moved on by the time since the last step, so 60 Hz frames do not judder. */
  private rawPosition(nowMs: number): Vec {
    const b = this.body as Body;
    const since = Math.max(0, Math.min(STEP_MS, nowMs - this.lastStepMs)) / 1000;
    return {
      x: Math.max(0, Math.min(POND_W, b.pos.x + b.vel.x * since)),
      y: Math.max(0, Math.min(POND_H, b.pos.y + b.vel.y * since)),
    };
  }
}

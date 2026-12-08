import {
  GOLD_VALUE,
  GRID_H,
  GRID_W,
  LOOP_SEC,
  RESULTS_SEC,
  REWIND_SEC,
  SEAT_HOLD_SEC,
  STRANGER_SEATS,
} from '../shared/constants.ts';
import { createIce, protectCells } from '../shared/ice.ts';
import { presentsForLoop, shoreCells } from '../shared/layouts.ts';
import type { Layout } from '../shared/layouts.ts';
import type { PondSnapshot, PondSnapshotBody } from '../shared/codec.ts';
import type { RosterEntry } from '../shared/protocol.ts';
import { step } from '../shared/step.ts';
import type { PondState } from '../shared/step.ts';
import type { Body, Input, PondEvent, Recording } from '../shared/types.ts';
import { HoleBlame, fallConsequence } from './blame.ts';
import { DelayedView, PERSONAS, createBotBrain } from './bot.ts';
import type { Persona } from './bot.ts';
import { revealDue, revealInfo, seatInfo } from './director.ts';
import type { RevealInfo, SeatTruth } from './director.ts';
import { Recorder, applyEchoEvent, dueEvents, echoInput, showsPlay } from './echo.ts';
import {
  NEUTRAL_INPUT,
  firstFreeSeat,
  humanResult,
  makeBody,
  newHuman,
  nextLayout,
  originSeat,
  recordingId,
  resetForSet,
  seatForNewcomer,
  shuffled,
  unusedPersona,
  validStrangers,
} from './seats.ts';
import type { Human, Joiner, Seat, SelfEcho, Stranger } from './seats.ts';
import type { Log } from './log.ts';

export type { Joiner } from './seats.ts';

/*
 * One pond: a set is 3 loops of LOOP_SEC with a REWIND_SEC rewind between them, then RESULTS_SEC
 * of results, then a new set (fresh ice, new strangers, the next layout). Between loops everything
 * rewinds except the ice. Seats: up to MAX_HUMANS_PER_POND humans, the rest stranger echoes
 * (recordings of real earlier players) or bots; each human also gets a self-echo per earlier loop.
 *
 * Clocks: `clock` is pond seconds since construction (serverT, dropsInAtT). `setT` is seconds since
 * the set started, rewinds included, and is what the step sees as state.t (ice sag timing). The
 * phase clock (`loopT`) is seconds into the current phase. A pond with no humans sits idle; the
 * next join starts a fresh set.
 */

export interface RecordingSource {
  /** The layout's pool is known to hold no recordings (it loaded and found none). False when unknown. */
  knownEmpty(layoutId: string): boolean;
  /**
   * Up to n recordings for the layout, none by the excluded visitors. With freeOrigins, only runs
   * recorded from one of those seats, at most one per seat (a stranger replays from its own spawn).
   */
  pickStrangers(layoutId: string, n: number, excludeVisitorIds: string[], freeOrigins?: readonly number[]): Recording[];
}

export interface SetResult {
  layoutId: string;
  /** Each human's first full loop, if they played it connected throughout. */
  recordings: Recording[];
  /**
   * bestSelf / worstSelf: 1-based loop number of the run (live, then as echoes) that delivered most / least.
   * selves: how many loops of the set the human played.
   */
  perHuman: NonNullable<ReturnType<typeof humanResult>>[];
  /**
   * stolenFrom: presents the stranger's echo scooped in this pond over the set; drowned: times it sank.
   * goldFrom: the first time it scooped the gold while a live human was in the pond, that human's time
   * zone (the score leader then, first-joined on a tie) and the wall-clock ms; null otherwise.
   */
  strangerOutcomes: Stranger['outcome'][];
}

export interface PondDeps {
  source: RecordingSource;
  rng: () => number;
  onSetEnd(r: SetResult): void;
  /** Wall clock in ms, for recording timestamps only. */
  now(): number;
  /**
   * The seat a human alone in the pond takes for a set, given the seat it had (null at first).
   * Defaults to a random seat other than the last, so recordings come from every origin seat.
   */
  soloSeat?(layout: Layout, previous: number | null): number;
  /** Structured info lines (who filled the seats each set). Silent by default. */
  log?: Log;
}

type Role = PondSnapshotBody['role'];
type Phase = PondSnapshot['phase'];
type LoopIndex = PondSnapshot['loopIndex'];

export type { RosterEntry };

/** You plus the stranger seats. */
const PRIMARY_SEATS = STRANGER_SEATS + 1;
/** A newcomer this early into a fresh set gets a body at once instead of waiting a loop. */
const JOIN_GRACE_SEC = 3;
const EPS = 1e-6;
type Owner = { kind: 'human'; human: Human } | { kind: 'echo'; echo: SelfEcho } | { kind: 'stranger'; s: Stranger } | { kind: 'bot' };

function freshState(): PondState {
  return { t: 0, ice: createIce(GRID_W, GRID_H), bodies: [], presents: [], events: [], scores: new Map() };
}

export class Pond {
  private layoutNow: Layout;
  private state: PondState = freshState();
  private clock = 0;
  private phaseNow: Phase = 'loop';
  private loopNow: LoopIndex = 0;
  private phaseT = 0;
  private setT = 0;
  private setNo = 0;
  private idle = true;
  private resultSent = true;
  private readonly humans = new Map<string, Human>();
  private participants: Human[] = [];
  private seats = new Map<number, Seat>();
  private selfEchoes: SelfEcho[] = [];
  private strangersThisSet: Stranger[] = [];
  private bodyById = new Map<number, Body>();
  private claims = new Map<number, number>();
  private view = new DelayedView();
  private blame = new HoleBlame<Human>(GRID_W * GRID_H);
  private names: Persona[] = [];
  private nextId = 1;
  /** Stranger echoes that emitted a mime this loop. */
  private readonly mimed = new Set<number>();
  private outbox: PondEvent[] = [];
  private reveals: { sessionId: string; info: RevealInfo[] }[] = [];

  readonly id: string;
  private readonly deps: PondDeps;

  constructor(id: string, layout: Layout, deps: PondDeps) {
    this.id = id;
    this.layoutNow = layout;
    this.deps = deps;
  }

  get phase(): Phase {
    return this.phaseNow;
  }

  get loopIndex(): LoopIndex {
    return this.loopNow;
  }

  /** Seconds into the current phase: the loop clock during a loop, rewind or results progress otherwise. */
  get loopT(): number {
    return this.phaseT;
  }

  get layout(): Layout {
    return this.layoutNow;
  }

  /** Pond seconds since construction: the snapshot serverT and the clock join() reports dropsInAtT on. */
  get serverT(): number {
    return this.clock;
  }

  /** No set is running: the pond emptied and finished its last set. The next join starts a fresh one. */
  get isIdle(): boolean {
    return this.idle;
  }

  /** The session holds a seat here (playing, waiting to drop in, or held after its socket dropped). */
  hasSession(sessionId: string): boolean {
    return this.humans.has(sessionId);
  }

  /**
   * Reports the running set now, with what was played so far (the instance is going away). Only
   * completed loops count, as always. No-op when idle or already reported; the set is never reported twice.
   */
  closeSet(): void {
    if (!this.idle && !this.resultSent) this.endSet();
  }

  /** The live sim state, for diagnostics and tests. Treat as read-only. */
  get world(): PondState {
    return this.state;
  }

  humanCount(): number {
    return this.humans.size;
  }

  freeSeats(): number {
    return Math.max(0, PRIMARY_SEATS - this.humans.size);
  }

  join(j: Joiner): { seat: number; dropsInAtT: number } {
    const known = this.humans.get(j.sessionId);
    if (known !== undefined) return this.reclaim(known);
    if (this.freeSeats() <= 0) throw new Error(`pond ${this.id} is full`);
    const human = newHuman(j, this.clock);
    if (this.humans.size === 0) {
      // An empty pond restarts around the newcomer, so the strangers are picked with them excluded.
      if (!this.resultSent) this.endSet();
      this.humans.set(j.sessionId, human);
      this.phaseT = 0;
      this.startSet();
      return { seat: human.seat, dropsInAtT: this.clock };
    }
    const seat = seatForNewcomer(this.seats.values(), j.visitorId);
    if (seat === null) throw new Error(`pond ${this.id} has no open seat`);
    human.seat = seat.index;
    this.humans.set(j.sessionId, human);
    if (this.phaseNow === 'loop' && this.loopNow === 0 && this.phaseT < JOIN_GRACE_SEC) {
      this.seatHuman(seat, human, true);
      return { seat: seat.index, dropsInAtT: this.clock };
    }
    human.status = 'pending';
    human.dropsInAtT = this.nextLoopStart();
    seat.reservedFor = human;
    return { seat: seat.index, dropsInAtT: human.dropsInAtT };
  }

  /** The socket dropped: the body stays, a bot drives it for SEAT_HOLD_SEC, and the same session may reclaim it. */
  leave(sessionId: string): void {
    const h = this.humans.get(sessionId);
    if (h === undefined || h.status === 'held') return;
    if (h.status === 'pending') {
      this.humans.delete(sessionId);
      const seat = this.seats.get(h.seat);
      if (seat?.reservedFor === h) seat.reservedFor = null;
      return;
    }
    const persona = PERSONAS[Math.floor(this.deps.rng() * PERSONAS.length)] as Persona;
    h.status = 'held';
    h.heldUntil = this.clock + SEAT_HOLD_SEC;
    h.runClean = false;
    h.input = NEUTRAL_INPUT;
    h.holdPersona = persona;
    h.holdBrain = createBotBrain(persona, this.deps.rng, this.claims);
  }

  input(sessionId: string, i: Input): void {
    const h = this.humans.get(sessionId);
    if (h === undefined || h.status !== 'active') return;
    // Copy the client fields only: grabTarget is server-only.
    h.input = { seq: i.seq, ax: i.ax, ay: i.ay, grab: i.grab === true };
    h.ackSeq = i.seq;
  }

  /** The client saw a mime in its camera view. Counts only in loop 2, for a stranger echo that really mimed this loop. */
  noteMimeSeen(sessionId: string, bodyId: number): void {
    const h = this.humans.get(sessionId);
    if (h === undefined || h.status !== 'active') return;
    if (this.phaseNow !== 'loop' || this.loopNow !== 1 || !this.mimed.has(bodyId)) return;
    h.mimeSeen = true;
  }

  /** The next snapshot for this session carries every cell that is not White. Unknown sessions are ignored. */
  resync(sessionId: string): void {
    this.humans.get(sessionId)?.sentStage.fill(0);
  }

  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    this.clock += dt;
    this.expireHolds();
    if (this.idle) return;
    if (this.phaseNow === 'loop') {
      this.simulate(dt);
      this.phaseT += dt;
      this.setT += dt;
      this.checkReveals();
      if (this.phaseT >= LOOP_SEC - EPS) {
        this.phaseT = Math.max(0, this.phaseT - LOOP_SEC);
        this.endLoop();
      }
    } else if (this.phaseNow === 'rewind') {
      this.phaseT += dt;
      this.setT += dt;
      if (this.phaseT >= REWIND_SEC - EPS) {
        this.phaseT = Math.max(0, this.phaseT - REWIND_SEC);
        this.startLoop((this.loopNow + 1) as LoopIndex);
      }
    } else {
      this.phaseT += dt;
      if (this.phaseT >= RESULTS_SEC - EPS) {
        this.phaseT = Math.max(0, this.phaseT - RESULTS_SEC);
        if (this.humans.size > 0) this.startSet();
        else this.goIdle();
      }
    }
  }

  snapshotFor(sessionId: string): PondSnapshot {
    const h = this.mustHuman(sessionId);
    const role = this.roleFor(h);
    const iceChanges: PondSnapshot['iceChanges'] = [];
    const stage = this.state.ice.stage;
    for (let cell = 0; cell < stage.length; cell++) {
      const now = stage[cell] as number;
      if (now === h.sentStage[cell]) continue;
      h.sentStage[cell] = now;
      iceChanges.push({ cell, stage: now as PondSnapshot['iceChanges'][number]['stage'] });
    }
    return {
      serverT: this.clock,
      phase: this.phaseNow,
      loopIndex: this.loopNow,
      loopT: this.phaseT,
      ackSeq: h.ackSeq,
      bodies: this.state.bodies.map((b) => ({
        id: b.id,
        seat: b.seat,
        role: role(b),
        x: b.pos.x,
        y: b.pos.y,
        vx: b.vel.x,
        vy: b.vel.y,
        stack: b.stack,
        gold: b.gold,
        alive: b.alive,
        tugTarget: b.tug?.targetId ?? -1,
      })),
      presents: this.state.presents
        .filter((p) => p.state !== 'banked')
        .map((p) => ({ id: p.id, x: p.pos.x, y: p.pos.y, state: p.state })),
      iceChanges,
    };
  }

  /** Names by body for this viewer. Says nothing about whether a rival is a person, a recording or a bot. */
  rosterFor(sessionId: string): RosterEntry[] {
    const viewer = this.mustHuman(sessionId);
    const role = this.roleFor(viewer);
    const loops = new Map(this.selfEchoes.filter((e) => e.human === viewer).map((e) => [e.bodyId, e.origin + 1]));
    return this.state.bodies.map((b) => {
      const loop = loops.get(b.id);
      return loop === undefined ? { seat: b.seat, bodyId: b.id, name: b.name, role: role(b) } : { seat: b.seat, bodyId: b.id, name: b.name, role: role(b), loop };
    });
  }

  /** Points this session has banked this set, live and through its echoes; 0 for an unknown session. */
  scoreFor(sessionId: string): number {
    const h = this.humans.get(sessionId);
    if (h === undefined) return 0;
    let total = 0;
    for (const d of h.delivered) total += d ?? 0;
    return total;
  }

  drainEvents(): PondEvent[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  pendingReveals(): { sessionId: string; info: RevealInfo[] }[] {
    const out = this.reveals;
    this.reveals = [];
    return out;
  }

  // ---- set and loop lifecycle ----

  private startSet(): void {
    if (this.setNo > 0) this.layoutNow = nextLayout(this.layoutNow);
    this.setNo += 1;
    this.idle = false;
    this.resultSent = false;
    this.state = freshState();
    protectCells(this.state.ice, shoreCells(this.layoutNow));
    this.setT = 0;
    this.blame = new HoleBlame<Human>(GRID_W * GRID_H);
    this.names = shuffled(PERSONAS, this.deps.rng);
    this.nextId = 1;
    this.participants = [];
    this.strangersThisSet = [];
    this.seats = new Map();
    if (this.humans.size === 1) {
      const solo = this.humans.values().next().value as Human;
      solo.seat = this.soloSeat(solo.bodyId === null ? null : solo.seat);
    }
    for (const h of this.humans.values()) {
      resetForSet(h);
      if (h.status === 'pending') h.status = 'active';
      h.bodyId = this.nextId++;
      this.seats.set(h.seat, { index: h.seat, bodyId: h.bodyId, occ: { kind: 'human', human: h }, reservedFor: null });
      this.participants.push(h);
    }
    // A stranger replays from the seat it was recorded in: its own spawn and sled. A run whose seat is
    // taken (by a human or an earlier stranger) is left out, and a bot fills in below.
    const free = this.layoutNow.spawns.map((_, i) => i).filter((i) => !this.seats.has(i));
    for (const rec of this.pickStrangers(PRIMARY_SEATS - this.humans.size, free)) {
      const index = originSeat(rec, this.layoutNow);
      if (this.seats.has(index)) continue;
      const s: Stranger = {
        rec,
        name: this.pickPersona().name,
        origin: index,
        prevT: -1,
        outcome: { recordingId: rec.id, stolenFrom: 0, drowned: 0, tookGold: false, goldFrom: null },
      };
      this.strangersThisSet.push(s);
      this.seats.set(index, { index, bodyId: this.nextId++, occ: { kind: 'stranger', s }, reservedFor: null });
    }
    const target = Math.min(PRIMARY_SEATS, this.layoutNow.spawns.length);
    // Asked only once bots are needed: "the pool is still small" must be true for this layout right now.
    let poolEmpty: boolean | null = null;
    let bots = 0;
    for (let index = firstFreeSeat(this.seats, this.layoutNow); this.seats.size < target && index !== null; index = firstFreeSeat(this.seats, this.layoutNow)) {
      poolEmpty ??= this.poolKnownEmpty();
      const persona = this.pickPersona();
      const brain = createBotBrain(persona, this.deps.rng, this.claims);
      this.seats.set(index, { index, bodyId: this.nextId++, occ: { kind: 'bot', persona, brain, poolEmpty }, reservedFor: null });
      bots++;
    }
    // A cold miss (the pool not loaded in time) shows here as bots with poolEmpty false.
    this.deps.log?.('info', 'pond.strangers', { pond: this.id, layout: this.layoutNow.id, strangers: this.strangersThisSet.length, bots, poolEmpty });
    this.startLoop(0);
  }

  private startLoop(i: LoopIndex): void {
    this.loopNow = i;
    this.phaseNow = 'loop';
    for (const h of this.humans.values()) {
      const seat = this.seats.get(h.seat);
      if (h.status === 'pending' && seat !== undefined) this.seatHuman(seat, h, false);
    }
    this.freshPerception();
    this.state.presents = presentsForLoop(this.layoutNow);
    const bodies = [...this.seats.values()].sort((a, b) => a.index - b.index).map((seat) => this.primaryBody(seat));
    // Echoes come after every seat's own body, so a recorded grab on a seat finds that seat's body first.
    this.selfEchoes = [];
    for (const h of this.humans.values()) {
      if (h.bodyId === null) continue;
      for (let j = 0; j < i; j++) {
        const rec = h.runs[j];
        if (rec === undefined) continue;
        const echo: SelfEcho = { bodyId: this.nextId++, human: h, rec, origin: j, prevT: -1 };
        this.selfEchoes.push(echo);
        bodies.push(makeBody(this.layoutNow, echo.bodyId, h.seat, 'self-echo', h.name, h.seat, rec));
      }
    }
    this.setBodies(bodies);
    for (const s of this.strangersThisSet) s.prevT = -1;
    this.mimed.clear();
    for (const h of this.humans.values()) {
      h.mimeSeen = false;
      if (h.bodyId !== null) this.startRun(h, h.bodyId);
    }
  }

  /**
   * Bots start every loop with no memory of the last one: a new delayed view, a new claims Map and
   * new brains (same personas), so no goal, tug intent or claim survives the rewind.
   */
  private freshPerception(): void {
    this.claims = new Map();
    this.view = new DelayedView();
    for (const seat of this.seats.values()) {
      if (seat.occ.kind === 'bot') seat.occ.brain = createBotBrain(seat.occ.persona, this.deps.rng, this.claims);
    }
    for (const h of this.humans.values()) {
      if (h.status === 'held' && h.holdPersona !== null) h.holdBrain = createBotBrain(h.holdPersona, this.deps.rng, this.claims);
    }
  }

  private endLoop(): void {
    const now = this.deps.now();
    for (const h of this.participants) {
      if (h.recorder === null) continue;
      const rec = h.recorder.finish({
        id: recordingId(now, this.deps.rng),
        layoutId: this.layoutNow.id,
        visitorId: h.visitorId,
        createdAt: now,
        tzOffsetMin: h.tzOffsetMin,
        country: h.country,
        initials: null,
      });
      h.runs[this.loopNow] = rec;
      // Only a run played connected throughout, by someone actually playing, becomes a stranger for others.
      if (h.firstLoop === this.loopNow && h.runClean && showsPlay(rec)) h.poolRecording = rec;
      h.recorder = null;
    }
    if (this.loopNow < 2) {
      this.phaseNow = 'rewind';
      return;
    }
    this.phaseNow = 'results';
    if (!this.resultSent) this.endSet();
  }

  private endSet(): void {
    this.resultSent = true;
    const result: SetResult = {
      layoutId: this.layoutNow.id,
      recordings: this.participants.flatMap((h) => (h.poolRecording === null ? [] : [h.poolRecording])),
      perHuman: this.participants.flatMap((h) => {
        const line = humanResult(h);
        return line === null ? [] : [line];
      }),
      strangerOutcomes: this.strangersThisSet.map((s) => ({ ...s.outcome })),
    };
    try {
      this.deps.onSetEnd(result);
    } catch (err) {
      console.error(JSON.stringify({ evt: 'pond.onSetEnd.failed', pond: this.id, err: String(err) }));
    }
  }

  private goIdle(): void {
    this.idle = true;
    this.phaseNow = 'loop';
    this.loopNow = 0;
    this.phaseT = 0;
    this.seats = new Map();
    this.selfEchoes = [];
    this.state = freshState();
    this.setBodies([]);
  }

  // ---- one sim tick ----

  private simulate(dt: number): void {
    const st = this.state;
    const loopT = this.phaseT;
    const t = this.setT;
    st.t = t;
    st.events = [];
    for (const p of st.presents) if (p.state === 'falling' && loopT >= p.landAt - EPS) p.state = 'ice';
    for (const h of this.humans.values()) {
      const body = h.bodyId === null ? undefined : this.bodyById.get(h.bodyId);
      if (h.recorder !== null && body !== undefined) h.recorder.sample(loopT, body);
    }

    let seen: PondState | null = null;
    const view = (): PondState => {
      if (seen === null) {
        this.view.push(t, st);
        seen = this.view.at(t);
      }
      return seen;
    };
    const inputs = new Map<number, Input>();
    for (const seat of this.seats.values()) {
      const body = this.bodyById.get(seat.bodyId);
      if (body === undefined) continue;
      const occ = seat.occ;
      if (occ.kind === 'bot') inputs.set(body.id, occ.brain.input(view(), body, t));
      else if (occ.kind === 'stranger') inputs.set(body.id, this.replay(body, occ.s.rec, occ.s, loopT));
      else if (occ.human.status === 'active') inputs.set(body.id, occ.human.input);
      else if (occ.human.holdBrain !== null) inputs.set(body.id, occ.human.holdBrain.input(view(), body, t));
    }
    for (const echo of this.selfEchoes) {
      const body = this.bodyById.get(echo.bodyId);
      if (body !== undefined) inputs.set(body.id, this.replay(body, echo.rec, echo, loopT));
    }

    this.blame.beforeStep(st.ice);
    step(st, inputs, dt);
    this.blame.afterStep(st, (b) => this.familyOf(b.id));
    for (const e of st.events) this.onEvent(e, loopT);
  }

  /** Echo replay order per tick: due events, then steering. Mimes land in state.events. */
  private replay(body: Body, rec: Recording, cursor: { prevT: number }, loopT: number): Input {
    for (const ev of dueEvents(rec, cursor.prevT, loopT)) applyEchoEvent(this.state, body, ev);
    cursor.prevT = loopT;
    return echoInput(body, rec, loopT);
  }

  private onEvent(e: PondEvent, loopT: number): void {
    this.outbox.push(e);
    const owner = this.ownerOf(e.bodyId);
    const live = owner?.kind === 'human' && owner.human.status === 'active' ? owner.human : null;
    switch (e.kind) {
      case 'scoop':
        if (live?.recorder != null && e.presentId !== undefined) live.recorder.event({ t: loopT, kind: 'scoop', presentId: e.presentId });
        if (owner?.kind === 'stranger') {
          owner.s.outcome.stolenFrom += 1;
          if (e.value === GOLD_VALUE) this.goldTaken(owner.s);
        }
        return;
      case 'grab': {
        const target = e.byId === undefined ? undefined : this.bodyById.get(e.byId);
        if (live?.recorder != null && target !== undefined) live.recorder.event({ t: loopT, kind: 'grab', seat: target.seat });
        return;
      }
      case 'release':
        live?.recorder?.event({ t: loopT, kind: 'release' });
        return;
      case 'deliver':
        if (live !== null) {
          live.recorder?.event({ t: loopT, kind: 'deliver' });
          live.delivered[this.loopNow] = (live.delivered[this.loopNow] ?? 0) + (e.value ?? 0);
        } else if (owner?.kind === 'echo') {
          this.creditEchoDelivery(e, owner.echo);
        }
        return;
      case 'fall':
        if (owner?.kind === 'stranger') owner.s.outcome.drowned += 1;
        this.judgeFall(e);
        return;
      case 'mime':
        if (owner?.kind === 'stranger') this.mimed.add(e.bodyId);
        return;
      default:
        return;
    }
  }

  /** A stranger echo scooped the gold: note whose it was, if a live human was here to lose it. */
  private goldTaken(s: Stranger): void {
    s.outcome.tookGold = true;
    if (s.outcome.goldFrom !== null) return;
    let victim: Human | null = null;
    let lead = -Infinity;
    for (const h of this.humans.values()) {
      if (h.status !== 'active' || h.bodyId === null) continue;
      const score = this.state.scores.get(h.bodyId) ?? 0;
      if (score > lead) {
        victim = h;
        lead = score;
      }
    }
    if (victim !== null) s.outcome.goldFrom = { tzOffsetMin: victim.tzOffsetMin, atMs: this.deps.now() };
  }

  /** A self-echo's delivery is its human's: the points move to the human's body and the event names them. */
  private creditEchoDelivery(e: PondEvent, echo: SelfEcho): void {
    const h = echo.human;
    const value = e.value ?? 0;
    h.delivered[echo.origin] = (h.delivered[echo.origin] ?? 0) + value;
    if (h.gone || h.bodyId === null) return;
    const scores = this.state.scores;
    const left = (scores.get(echo.bodyId) ?? 0) - value;
    if (left > 0) scores.set(echo.bodyId, left);
    else scores.delete(echo.bodyId);
    scores.set(h.bodyId, (scores.get(h.bodyId) ?? 0) + value);
    e.byId = h.bodyId;
  }

  private judgeFall(e: PondEvent): void {
    const victim = this.bodyById.get(e.bodyId);
    if (victim === undefined || e.cell === undefined) return;
    const verdict = fallConsequence<Human>({
      victim: victim.kind,
      victimFamily: this.familyOf(victim.id),
      holeOwner: this.blame.ownerOf(e.cell),
      flungBy: e.byId === undefined ? null : this.familyOf(e.byId),
    });
    if (verdict === null || verdict.by.gone || verdict.by.bodyId === null) return;
    const value = e.value ?? 0;
    this.outbox.push({ t: e.t, kind: verdict.kind, bodyId: victim.id, byId: verdict.by.bodyId, cell: e.cell, value });
    if (verdict.kind === 'selfDrown') verdict.by.selfDrowned += 1;
  }

  private checkReveals(): void {
    if (this.loopNow !== 1) return;
    for (const h of this.humans.values()) {
      if (h.revealed || h.status !== 'active' || h.bodyId === null) continue;
      if (!revealDue(this.loopNow, this.phaseT, h.mimeSeen)) continue;
      h.revealed = true;
      this.outbox.push({ t: this.state.t, kind: 'reveal', bodyId: h.bodyId });
      this.reveals.push({ sessionId: h.sessionId, info: this.revealInfoFor(h) });
    }
  }

  /** The truth about every seat but the viewer's, for the reveal. */
  private revealInfoFor(viewer: Human): RevealInfo[] {
    const rivals = [...this.seats.values()].filter((s) => s.index !== viewer.seat).map((s) => this.seatTruth(s));
    return revealInfo(rivals, this.layoutNow);
  }

  private seatTruth(s: Seat): SeatTruth {
    if (s.occ.kind === 'stranger') return { seat: s.index, bodyId: s.bodyId, kind: 'stranger', rec: s.occ.s.rec };
    if (s.occ.kind === 'bot') return { seat: s.index, bodyId: s.bodyId, kind: 'bot', poolEmpty: s.occ.poolEmpty };
    return { seat: s.index, bodyId: s.bodyId, kind: 'human' };
  }

  /** A seat changed hands: every connected human who already saw the reveal gets that seat's new truth. */
  private correctReveals(seat: Seat): void {
    for (const h of this.humans.values()) {
      if (!h.revealed || h.status !== 'active' || h.seat === seat.index) continue;
      this.reveals.push({ sessionId: h.sessionId, info: [seatInfo(this.seatTruth(seat))] });
    }
  }

  // ---- seats ----

  private reclaim(h: Human): { seat: number; dropsInAtT: number } {
    // A new connection needs the whole ice again.
    h.sentStage.fill(0);
    if (h.status === 'pending') return { seat: h.seat, dropsInAtT: h.dropsInAtT };
    if (h.status === 'held') {
      h.status = 'active';
      h.holdBrain = null;
      h.input = NEUTRAL_INPUT;
    }
    // The new connection has none of the tags it was shown; send the reveal again, as things stand now.
    if (h.revealed) this.reveals.push({ sessionId: h.sessionId, info: this.revealInfoFor(h) });
    return { seat: h.seat, dropsInAtT: this.clock };
  }

  /** Puts a human in a seat; mid-loop the seat's current body is swapped for theirs at the seat's spawn. */
  private seatHuman(seat: Seat, h: Human, midLoop: boolean): void {
    const oldId = seat.bodyId;
    h.status = 'active';
    h.bodyId = this.nextId++;
    seat.occ = { kind: 'human', human: h };
    seat.bodyId = h.bodyId;
    seat.reservedFor = null;
    this.participants.push(h);
    for (const [target, by] of this.claims) if (target === oldId || by === oldId) this.claims.delete(target);
    this.correctReveals(seat);
    if (!midLoop) return;
    const body = this.primaryBody(seat);
    this.setBodies(this.state.bodies.map((b) => (b.id === oldId ? body : b)));
    this.startRun(h, body.id);
  }

  private startRun(h: Human, bodyId: number): void {
    h.recorder = new Recorder(bodyId);
    h.runClean = h.status === 'active';
    h.firstLoop ??= this.loopNow;
    h.lastLoop = this.loopNow;
  }

  private expireHolds(): void {
    for (const h of [...this.humans.values()]) {
      if (h.status !== 'held' || this.clock < h.heldUntil - EPS) continue;
      this.humans.delete(h.sessionId);
      h.gone = true;
      h.recorder = null;
      h.holdBrain = null;
      const seat = this.seats.get(h.seat);
      if (seat === undefined || seat.occ.kind !== 'human' || seat.occ.human !== h) continue;
      const persona = this.pickPersona();
      // A person left this seat; that, not the pool, is why it is a bot now.
      seat.occ = { kind: 'bot', persona, brain: createBotBrain(persona, this.deps.rng, this.claims), poolEmpty: false };
      const body = this.bodyById.get(seat.bodyId);
      if (body !== undefined) {
        body.kind = 'bot';
        body.name = persona.name;
      }
      this.correctReveals(seat);
    }
  }

  private primaryBody(seat: Seat): Body {
    const occ = seat.occ;
    const layout = this.layoutNow;
    if (occ.kind === 'human') return makeBody(layout, seat.bodyId, seat.index, 'human', occ.human.name, seat.index, null);
    if (occ.kind === 'bot') return makeBody(layout, seat.bodyId, seat.index, 'bot', occ.persona.name, seat.index, null);
    return makeBody(layout, seat.bodyId, seat.index, 'stranger-echo', occ.s.name, occ.s.origin, occ.s.rec);
  }

  private pickPersona(): Persona {
    return unusedPersona(this.names, this.seats.values(), this.humans.values());
  }

  /** A lone human's seat: injected, or random among the spawns but never the seat it just had. */
  private soloSeat(previous: number | null): number {
    const n = this.layoutNow.spawns.length;
    if (this.deps.soloSeat !== undefined) return this.deps.soloSeat(this.layoutNow, previous);
    if (previous === null || n < 2) return Math.min(n - 1, Math.floor(this.deps.rng() * n));
    return (previous + 1 + Math.min(n - 2, Math.floor(this.deps.rng() * (n - 1)))) % n;
  }

  /** Never throws: an unanswerable question reads as "not known to be empty". */
  private poolKnownEmpty(): boolean {
    try {
      return this.deps.source.knownEmpty(this.layoutNow.id) === true;
    } catch (err) {
      console.warn(JSON.stringify({ evt: 'pond.knownEmpty.failed', pond: this.id, layout: this.layoutNow.id, err: String(err) }));
      return false;
    }
  }

  private pickStrangers(n: number, freeOrigins: readonly number[]): Recording[] {
    if (n <= 0) return [];
    const exclude = [...this.humans.values()].map((h) => h.visitorId);
    let picked: unknown;
    try {
      picked = this.deps.source.pickStrangers(this.layoutNow.id, n, exclude, freeOrigins);
    } catch (err) {
      console.warn(JSON.stringify({ evt: 'pond.pickStrangers.failed', pond: this.id, layout: this.layoutNow.id, err: String(err) }));
      return [];
    }
    const { kept, dropped } = validStrangers(picked, this.layoutNow.id, exclude, n);
    if (dropped > 0) {
      console.warn(JSON.stringify({ evt: 'pond.strangers.dropped', pond: this.id, layout: this.layoutNow.id, dropped }));
    }
    return kept;
  }

  // ---- lookups ----

  private setBodies(bodies: Body[]): void {
    this.state.bodies = bodies;
    this.bodyById = new Map(bodies.map((b) => [b.id, b]));
  }

  private ownerOf(bodyId: number): Owner | null {
    for (const seat of this.seats.values()) {
      if (seat.bodyId !== bodyId) continue;
      if (seat.occ.kind === 'human') return { kind: 'human', human: seat.occ.human };
      if (seat.occ.kind === 'stranger') return { kind: 'stranger', s: seat.occ.s };
      return { kind: 'bot' };
    }
    const echo = this.selfEchoes.find((e) => e.bodyId === bodyId);
    return echo === undefined ? null : { kind: 'echo', echo };
  }

  /** The human whose family (live body plus self-echoes) this body belongs to. */
  private familyOf(bodyId: number): Human | null {
    const owner = this.ownerOf(bodyId);
    if (owner?.kind === 'human') return owner.human;
    if (owner?.kind === 'echo') return owner.echo.human;
    return null;
  }

  private roleFor(viewer: Human): (b: Body) => Role {
    const mine = new Set(this.selfEchoes.filter((e) => e.human === viewer).map((e) => e.bodyId));
    const you = viewer.status === 'pending' ? null : viewer.bodyId;
    return (b) => (b.id === you ? 'you' : mine.has(b.id) ? 'self-echo' : 'rival');
  }

  private mustHuman(sessionId: string): Human {
    const h = this.humans.get(sessionId);
    if (h === undefined) throw new Error(`pond ${this.id}: unknown session ${sessionId}`);
    return h;
  }

  private nextLoopStart(): number {
    if (this.phaseNow === 'rewind') return this.clock + (REWIND_SEC - this.phaseT);
    if (this.phaseNow === 'results') return this.clock + (RESULTS_SEC - this.phaseT);
    const after = this.loopNow < 2 ? REWIND_SEC : RESULTS_SEC;
    return this.clock + (LOOP_SEC - this.phaseT) + after;
  }
}

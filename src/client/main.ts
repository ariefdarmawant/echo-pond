import type { PondSnapshot, PondSnapshotBody } from '../shared/codec.ts';
import { CELL_PX, GOLD_VALUE, GRID_H, GRID_W, LOOP_SEC, REWIND_SEC, SIM_HZ } from '../shared/constants.ts';
import * as copy from '../shared/copy.ts';
import { IceStage, cellOf } from '../shared/ice.ts';
import { LAYOUTS } from '../shared/layouts.ts';
import type { Layout } from '../shared/layouts.ts';
import { createFixedStep } from '../shared/loop.ts';
import type { Afterlife, RevealInfo, RosterEntry, ServerMessage, SetEndSummary } from '../shared/protocol.ts';
import type { PondEvent, Vec } from '../shared/types.ts';
import { iceChanges } from './art/ice.ts';
import { Sound } from './audio.ts';
import { inView } from './camera.ts';
import type { Rect } from './camera.ts';
import { createControls } from './input.ts';
import { IceTimeline, InterpBuffer } from './interp.ts';
import { WorldClockQueue, centreNotice, hintShowing, revealSchedule, wakeLineTarget } from './moments.ts';
import { RttMeter, connect, makeVisitorId, persistentId, storedValue } from './net.ts';
import type { NetLink, NetStatus } from './net.ts';
import { Predictor } from './predict.ts';
import { ACTION_MS, POND_H, POND_W, Renderer, speed01 } from './render.ts';
import type { ActionKind, Plate, Scene } from './render.ts';
import { Tape, rewindProgress } from './tape.ts';
import { Ui } from './ui.ts';
import type { TagLine } from './ui.ts';

/*
 * Wires the page: title, socket, prediction, interpolation, input, the renderer, sound and the
 * moments. Everything the server reports is shown when the drawn world reaches it (moments.ts).
 */

const VISITOR_KEY = 'echo-pond.visitor';
const SEAT_KEY = 'echo-pond.seat';
const WAKE_MS = 5000;
const CAPTION_MS = REWIND_SEC * 1000 + 1200;
const AFTERLIFE_RETRY_MS = 2000;
const FULL_RETRY_SEC = 10;
/** The server keeps a set's recordings this long for initials (hub INITIALS_WINDOW_MS), less a margin. */
const SIGN_WINDOW_MS = 14_000;
const COVER_FADE_MS = 1200;
/** Sleigh bells start this long before the gold lands. */
const BELL_LEAD_SEC = 3.2;
/** The sim poll; createFixedStep turns it into whole SIM_HZ steps. */
const POLL_MS = 8;
const POND_RECT: Rect = { x: 0, y: 0, w: POND_W, h: POND_H };

const canvas = document.getElementById('pond') as HTMLCanvasElement;
const grabButton = document.getElementById('grab') as HTMLElement;

const visitor = persistentId(() => window.localStorage, VISITOR_KEY, makeVisitorId);
const seatToken = storedValue(() => window.sessionStorage, SEAT_KEY);
const tzOffsetMin = -new Date().getTimezoneOffset();

const sound = new Sound();
const renderer = new Renderer(canvas);
const interp = new InterpBuffer();
const ice = new IceTimeline(GRID_W * GRID_H);
const predictor = new Predictor();
const rtt = new RttMeter();
const tape = new Tape();
const controls = createControls(document.body, grabButton);
const ui = new Ui(
  {
    onSkate: start,
    onInitials: (value) => link?.control({ t: 'initials', value }),
    onMute: (m) => sound.setMuted(m),
  },
  sound.muted,
);

const roster = new Map<number, RosterEntry>();
/** Reveal truth by seat, as shown now. */
const reveals = new Map<number, RevealInfo>();
/** Flip animation state by seat. */
const flipped = new Map<number, { was: Plate['kind']; flipAt: number }>();
let flips: { info: RevealInfo; at: number }[] = [];
let flipCount = 0;
const actions = new Map<number, { at: number; kind: ActionKind }>();
/** Rival bodies whose mime was seen in view this loop, in the order seen. */
const mimesSeen: number[] = [];
type Timed = { kind: 'events'; events: PondEvent[] } | { kind: 'reveal'; info: RevealInfo[] } | { kind: 'score'; score: number };
const timed = new WorldClockQueue<Timed>();
const sagAt = new Map<number, number>();
const drawnIce = new Uint8Array(GRID_W * GRID_H);
const presentState = new Map<number, string>();

let link: NetLink | null = null;
let latest: PondSnapshot | null = null;
let lastView: PondSnapshot | null = null;
let layout: Layout | null = null;
let resetIceNext = true;
let joinAtServerT: number | null = null;
let score = 0;
let wake: { text: string; shownAt: number | null } | null = null;
let caption: { text: string; until: number } | null = null;
let statusLine = '';
let returnLine: string | null = null;
/** The wake line the title showed (from GET /api/hello); the socket's hello then adds nothing. */
let titleWake: string | null = null;
let pendingResult: { r: SetEndSummary; at: number } | null = null;
let signUntil = 0;
let phaseMark = '';
let bellMark = '';
let lastMe: { x: number; y: number; t: number } | null = null;
let firstViewAt: number | null = null;
/** When this page's player first skated in a loop: the goal and controls hint runs from here. */
let firstPlayAt: number | null = null;
/** Ice changes drawn up to this serverT are a catch-up (a new connection or a resync): no cracks or sounds. */
let quietIceUntil = Infinity;

const now = (): number => performance.now();

// ---- layout ----

function layoutPage(): void {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const guess = renderer.fit(w, h - Ui.hudHeight(2));
  const hudH = Ui.hudHeight(guess.cssScale);
  const f = renderer.fit(w, h - hudH);
  ui.layout(f.cssW, f.cssH, f.cssScale, hudH);
}
layoutPage();
window.addEventListener('resize', layoutPage);
ui.showTitle(null, null);
document.getElementById('skate')?.addEventListener('pointerdown', (e) => e.stopPropagation());

// ---- helpers ----

function myBodyId(): number | null {
  for (const r of roster.values()) if (r.role === 'you') return r.bodyId;
  return null;
}

function setLayout(id: string): void {
  layout = LAYOUTS.find((l) => l.id === id) ?? null;
}

function newSet(): void {
  reveals.clear();
  flipped.clear();
  flips = [];
  flipCount = 0;
  mimesSeen.length = 0;
}

const pan = (x: number): number => (x / POND_W - 0.5) * 1.6;

/** 1 next to you, fading over the pond; a floor so far sounds are still heard. */
function near(p: Vec): number {
  const me = lastMe;
  if (me === null) return 0.4;
  return Math.max(0.15, 1 - Math.hypot(p.x - me.x, p.y - me.y) / 280);
}

function cellCentre(cell: number): Vec {
  return { x: (cell % GRID_W) * CELL_PX + CELL_PX / 2, y: Math.floor(cell / GRID_W) * CELL_PX + CELL_PX / 2 };
}

// ---- title and start ----

function start(): void {
  sound.unlock();
  if (link !== null) return;
  ui.hideTitle();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  link = connect(`${proto}://${location.host}/ws`, { onSnapshot, onMessage, onStatus }, {
    visitorId: visitor.get(),
    tzOffsetMin,
    seat: seatToken,
    now,
  });
}

// Any later gesture also wakes audio a browser suspended.
window.addEventListener('pointerdown', () => sound.unlock(), { passive: true });
window.addEventListener('keydown', () => sound.unlock());

// ---- socket ----

function onSnapshot(s: PondSnapshot, recvMs: number): void {
  ice.push(s.serverT, s.iceChanges, resetIceNext);
  resetIceNext = false;
  interp.push(s, recvMs);
  predictor.onSnapshot(s, recvMs);
  rtt.acked(s.ackSeq, recvMs);
  timed.stamp(s.serverT);
  if (quietIceUntil === Infinity) quietIceUntil = s.serverT;
  latest = s;
}

function onMessage(m: ServerMessage): void {
  switch (m.t) {
    case 'hello':
      // A new connection: the pond clock and its ice deltas start over.
      interp.clear();
      ice.flush();
      timed.clear();
      tape.clear();
      renderer.reset();
      resetIceNext = true;
      predictor.reset();
      rtt.reset();
      latest = null;
      lastView = null;
      joinAtServerT = null;
      quietIceUntil = Infinity;
      setLayout(m.layoutId);
      if (m.moved) {
        newSet();
        ui.toast(copy.moved());
      } else if (m.wake !== null && wake === null && titleWake === null) wake = { text: m.wake, shownAt: null };
      return;
    case 'roster':
      roster.clear();
      for (const r of m.seats) roster.set(r.bodyId, r);
      setLayout(m.layoutId);
      timed.hold({ kind: 'score', score: m.score });
      return;
    case 'events':
      timed.hold({ kind: 'events', events: m.events });
      return;
    case 'reveal':
      timed.hold({ kind: 'reveal', info: m.info });
      return;
    case 'setEnd':
      score = m.result.delivered;
      pendingResult = { r: m.result, at: now() };
      return;
    case 'joining':
      joinAtServerT = m.atServerT;
      return;
    case 'full':
      statusLine = copy.pondFull(FULL_RETRY_SEC);
      return;
  }
}

function onStatus(s: NetStatus): void {
  if (s.kind === 'open' || s.kind === 'connecting') {
    if (s.kind === 'open') statusLine = '';
    return;
  }
  predictor.reset();
  if (s.kind === 'replaced') statusLine = copy.otherTab();
  else if (s.kind === 'full') statusLine = copy.pondFull(FULL_RETRY_SEC);
  // Paused while hidden: nobody is looking, and showing the tab again reconnects.
  else if (s.kind === 'paused') statusLine = '';
  else if (s.inMs > 0) statusLine = copy.reconnecting();
}

// ---- what the server said, on the drawn clock ----

/** silent: catching up after the tab was hidden, so state only, no sound or banners. */
function apply(m: Timed, view: PondSnapshot | null, silent: boolean): void {
  if (m.kind === 'score') {
    score = m.score;
    return;
  }
  if (m.kind === 'reveal') {
    for (const f of revealSchedule(m.info, mimesSeen, reveals, now())) {
      if (silent) reveals.set(f.info.seat, f.info);
      else flips.push(f);
    }
    return;
  }
  if (silent) return;
  for (const e of m.events) onEvent(e, view);
}

function onEvent(e: PondEvent, view: PondSnapshot | null): void {
  const me = myBodyId();
  const t = now();
  const b = view?.bodies.find((x) => x.id === e.bodyId);
  const mine = e.bodyId === me || (e.byId !== undefined && e.byId === me && (e.kind === 'deliver' || e.kind === 'scoop'));
  const at: Vec | null = b === undefined ? null : { x: b.x, y: b.y };
  switch (e.kind) {
    case 'scoop':
      actions.set(e.bodyId, { at: t, kind: 'scoop' });
      if (at !== null) renderer.fx.sparkle(at.x, at.y - 4, e.value === GOLD_VALUE);
      if (at !== null && (mine || roster.get(e.bodyId)?.role === 'self-echo')) sound.scoop(pan(at.x), e.value === GOLD_VALUE);
      return;
    case 'grab':
    case 'release':
      actions.set(e.bodyId, { at: t, kind: e.kind });
      return;
    case 'deliver': {
      actions.set(e.bodyId, { at: t, kind: 'deliver' });
      const sled = layout?.sleds[b?.seat ?? -1];
      if (sled !== undefined) renderer.fx.sparkle(sled.x, sled.y - 4, (e.value ?? 0) >= GOLD_VALUE);
      if (mine && sled !== undefined) sound.deliver(pan(sled.x));
      if (me !== null && e.byId === me) ui.banner(copy.selfDelivered(e.value ?? 0), 'gold');
      return;
    }
    case 'fall':
      if (at !== null) {
        renderer.fx.splash(at.x, at.y);
        if ((e.value ?? 0) > 0) renderer.fx.burst(at.x, at.y, e.value ?? 0);
        sound.splash(pan(at.x), near(at));
      }
      return;
    case 'mime':
      actions.set(e.bodyId, { at: t, kind: 'mime' });
      if (at !== null) renderer.fx.nothing(at.x + (b !== undefined && b.vx < 0 ? -6 : 6), at.y - 2);
      noteMime(e.bodyId, b);
      return;
    case 'trap':
      if (me !== null && e.byId === me) ui.banner(copy.trap(roster.get(e.bodyId)?.name ?? copy.someone()), 'red');
      return;
    case 'selfDrown':
      if (me !== null && e.byId === me) ui.banner(copy.selfDrown(e.value ?? 0), 'red');
      return;
    default:
      return;
  }
}

/** A rival mimed where the viewer can see it: tell the server once per rival per loop. */
function noteMime(bodyId: number, b: PondSnapshotBody | undefined): void {
  if (link === null || document.visibilityState !== 'visible' || mimesSeen.includes(bodyId)) return;
  if (roster.get(bodyId)?.role !== 'rival' || b === undefined || !inView(POND_RECT, b)) return;
  mimesSeen.push(bodyId);
  link.control({ t: 'mimeSeen', bodyId });
}

// ---- sim steps and input ----

const fixed = createFixedStep(SIM_HZ);
fixed.advance(now());
function simulate(): void {
  const n = fixed.advance(now());
  if (link === null) return;
  for (let i = 0; i < n; i++) {
    const t = now();
    const out = predictor.tick(controls.read(), t);
    if (out !== null) {
      link.send(out);
      rtt.sent(out.seq, t);
    }
  }
}
setInterval(simulate, POLL_MS);

document.addEventListener('visibilitychange', () => {
  if (link === null) return;
  // After 2 minutes hidden the link lets go of the pond; shown again, it reconnects.
  link.setHidden(document.visibilityState === 'hidden');
  if (document.visibilityState === 'hidden') {
    // The server holds the last input; leave it neutral rather than skating on unseen.
    controls.release();
    sound.skate(0, false);
    const out = predictor.tick({ ax: 0, ay: 0, grab: false }, now());
    if (out !== null) link.send(out);
    return;
  }
  interp.resync();
  ice.flush();
  quietIceUntil = latest?.serverT ?? Infinity;
  for (const m of timed.drain()) apply(m, null, true);
  link.control({ t: 'resync' });
});

// ---- afterlife ----

async function loadAfterlife(retry: boolean): Promise<void> {
  try {
    const res = await fetch(`/api/afterlife?v=${encodeURIComponent(visitor.get())}`, { cache: 'no-store' });
    if (res.status === 429 && retry) {
      setTimeout(() => void loadAfterlife(false), AFTERLIFE_RETRY_MS);
      return;
    }
    if (res.status !== 200) return;
    returnLine = copy.returnLine((await res.json()) as Afterlife);
    if (ui.titleShown) ui.showTitle(titleWake, returnLine);
    else ui.toast(returnLine, 8000);
  } catch {
    // No line is better than a wrong one.
  }
}
void loadAfterlife(true);

/** The wake line, asked by the page itself, so the title can say it before anyone presses Skate. */
async function loadWake(): Promise<void> {
  try {
    const q = seatToken.get() === null ? '' : '?seat=1';
    const res = await fetch(`/api/hello${q}`, { cache: 'no-store' });
    if (res.status !== 200) return;
    const body = (await res.json()) as { wake?: unknown };
    if (typeof body.wake !== 'string') return;
    const target = wakeLineTarget(ui.titleShown, wake !== null || titleWake !== null);
    if (target === 'title') {
      titleWake = body.wake;
      ui.showTitle(titleWake, returnLine);
    } else if (target === 'pond') {
      // Skate was pressed before the answer came: say it over the pond instead.
      wake = { text: body.wake, shownAt: null };
    }
  } catch {
    // The socket's hello still carries a line if there is one to say.
  }
}
void loadWake();

// ---- per frame ----

function clockText(v: PondSnapshot): string {
  if (v.phase === 'loop') return copy.loopClock(v.loopIndex + 1, LOOP_SEC - v.loopT);
  if (v.phase === 'rewind') return copy.loopClock(v.loopIndex + 2, LOOP_SEC);
  return copy.loopClock(3, 0);
}

/** Phase changes as drawn: the rewind whirr and caption, a new set, the results card. */
function onDrawnPhase(v: PondSnapshot, t: number): void {
  const mark = `${v.phase}:${v.loopIndex}`;
  if (mark === phaseMark) return;
  const first = phaseMark === '';
  phaseMark = mark;
  if (first) return;
  if (v.phase === 'rewind') {
    sound.rewind(REWIND_SEC);
    caption = { text: copy.loopCaption(v.loopIndex + 2), until: t + CAPTION_MS };
  } else if (v.phase === 'loop') {
    mimesSeen.length = 0;
    if (v.loopIndex === 0) {
      newSet();
      ui.dockResults();
    }
  }
}

function showResultsWhenDrawn(v: PondSnapshot, t: number): void {
  if (pendingResult === null || v.phase !== 'results') return;
  const { r, at } = pendingResult;
  pendingResult = null;
  const lines = [copy.results(r.delivered, r.bestSelf, r.worstSelf, r.selves)];
  if (r.recorded) lines.push(copy.afterlifeLine());
  ui.showResults(lines, r.recorded);
  signUntil = at + SIGN_WINDOW_MS;
  if (t > signUntil) ui.hideResults();
}

function runFlips(t: number): void {
  while (flips.length > 0 && (flips[0] as { at: number }).at <= t) {
    const f = flips.shift() as { info: RevealInfo };
    const before = reveals.get(f.info.seat);
    reveals.set(f.info.seat, f.info);
    flipped.set(f.info.seat, { was: before === undefined ? 'name' : plateKind(before), flipAt: t });
    sound.chime(flipCount++);
  }
}

const plateKind = (info: RevealInfo): Plate['kind'] => (info.kind === 'bot' ? 'bot' : 'real');

function plates(): Map<number, Plate> {
  const out = new Map<number, Plate>();
  for (const r of roster.values()) {
    if (r.role === 'self-echo' && r.loop !== undefined) {
      out.set(r.bodyId, { text: copy.echoLabel(r.loop), kind: 'echo', was: 'echo', flipAt: -Infinity });
      continue;
    }
    if (r.role !== 'rival') continue;
    const info = reveals.get(r.seat);
    const f = flipped.get(r.seat);
    const kind = info === undefined ? 'name' : plateKind(info);
    out.set(r.bodyId, { text: r.name, kind, was: f?.was ?? kind, flipAt: f?.flipAt ?? -Infinity });
  }
  return out;
}

function tagLines(): TagLine[] {
  const seats = new Map<number, RosterEntry>();
  for (const r of roster.values()) if (r.role === 'rival' && !seats.has(r.seat)) seats.set(r.seat, r);
  const out: TagLine[] = [];
  for (const r of [...seats.values()].sort((a, b) => a.seat - b.seat)) {
    const info = reveals.get(r.seat);
    if (info === undefined) continue;
    const text = copy.nameTag(r.name, copy.revealTag(info, Date.now()), info.kind === 'recording' ? info.initials : null);
    out.push({ key: String(r.seat), text, kind: info.kind === 'bot' ? 'bot' : 'real' });
  }
  return out;
}

/** Cracks, sags and breaks as the drawn ice changes. */
function onIceDrawn(t: number, drawnT: number | null): void {
  const changes = iceChanges(drawnIce, ice.stage);
  if (changes.length === 0) return;
  drawnIce.set(ice.stage);
  const quiet = drawnT === null || drawnT <= quietIceUntil;
  let sounds = 0;
  for (const ch of changes) {
    const p = cellCentre(ch.cell);
    if (ch.to === IceStage.White) {
      sagAt.delete(ch.cell);
      continue;
    }
    if (ch.to === IceStage.Sagging) sagAt.set(ch.cell, t);
    if (quiet) continue;
    if (ch.to === IceStage.Hole) {
      sagAt.delete(ch.cell);
      renderer.fx.shatter(p.x, p.y);
      if (sounds++ < 2) sound.breakIce(pan(p.x), near(p));
    } else if (ch.to > ch.from) {
      renderer.fx.crackle(p.x, p.y);
      if (sounds++ < 2 && changes.length < 40) sound.crack(pan(p.x), near(p));
    }
  }
}

function onPresentsDrawn(v: PondSnapshot): void {
  for (const p of v.presents) {
    const was = presentState.get(p.id);
    if (was === 'falling' && p.state === 'ice' && v.phase === 'loop') {
      renderer.fx.puff(p.x, p.y + 1);
      sound.thump(pan(p.x));
    }
    presentState.set(p.id, p.state);
  }
}

function sleighBell(v: PondSnapshot): void {
  const gold = layout?.drops.find((d) => d.value === GOLD_VALUE);
  if (gold === undefined || v.phase !== 'loop') return;
  const mark = `${v.loopIndex}`;
  if (bellMark === mark || v.loopT < gold.t - BELL_LEAD_SEC || v.loopT > gold.t) return;
  bellMark = mark;
  sound.sleighBell(Math.max(0.5, gold.t - v.loopT), 0.8, -0.8);
}

function skateSounds(view: PondSnapshot, mePos: Vec | null, meBody: PondSnapshotBody | null, t: number): void {
  if (mePos === null || meBody === null || !meBody.alive || view.phase !== 'loop') {
    sound.skate(0, false);
    lastMe = mePos === null ? lastMe : { ...mePos, t };
    return;
  }
  const dt = lastMe === null ? 0 : (t - lastMe.t) / 1000;
  const v = dt > 0 && lastMe !== null ? { vx: (mePos.x - lastMe.x) / dt, vy: (mePos.y - lastMe.y) / dt } : { vx: meBody.vx, vy: meBody.vy };
  lastMe = { ...mePos, t };
  const input = controls.read();
  sound.skate(speed01(v), input.ax !== 0 || input.ay !== 0);
  const stage = ice.stage[cellOf(mePos)] as IceStage;
  const load = [0, 0.35, 0.65, 1, 0][stage] as number;
  sound.creak(load + Math.min(0.3, meBody.stack * 0.06) * (load > 0 || meBody.stack >= 2 ? 1 : 0));
}

/** A touch screen held upright: the pond is too small to play there. */
function portraitPhone(): boolean {
  return window.innerHeight > window.innerWidth && window.matchMedia?.('(pointer: coarse)').matches === true;
}

function frame(): void {
  const t = now();
  const sampled = interp.sample(t) ?? lastView;
  lastView = sampled;
  const view = sampled;
  let rewindK: number | null = null;
  let drawn: Scene['view'] = view;

  if (view !== null) {
    ice.advanceTo(view.serverT);
    for (const m of timed.due(view.serverT)) apply(m, view, false);
    onDrawnPhase(view, t);
    tape.record(view);
    if (view.phase === 'rewind') {
      rewindK = rewindProgress(view.loopT, REWIND_SEC);
      const f = tape.play(rewindK);
      if (f !== null) drawn = { phase: 'loop', loopIndex: view.loopIndex, loopT: f.loopT, bodies: f.bodies, presents: f.presents };
    }
    onPresentsDrawn(view);
    sleighBell(view);
    showResultsWhenDrawn(view, t);
    if (firstViewAt === null) firstViewAt = t;
    if (wake !== null && wake.shownAt === null) wake.shownAt = t;
  }
  onIceDrawn(t, view?.serverT ?? null);
  runFlips(t);
  for (const [id, a] of actions) if (t - a.at >= ACTION_MS) actions.delete(id);
  if (ui.signing && t > signUntil && signUntil > 0) ui.hideResults();

  const meBody: PondSnapshotBody | null = latest?.bodies.find((b) => b.role === 'you') ?? null;
  const mePos = predictor.position(t);
  const spectating = joinAtServerT !== null && latest !== null && latest.serverT < joinAtServerT;
  const cover = firstViewAt === null ? 1 : Math.max(0, 1 - (t - firstViewAt) / COVER_FADE_MS);
  if (firstPlayAt === null && view?.phase === 'loop' && meBody !== null && !spectating) firstPlayAt = t;

  renderer.draw({
    view: drawn,
    me: meBody,
    mePos: mePos ?? (meBody === null ? null : { x: meBody.x, y: meBody.y }),
    meGrabbing: controls.read().grab,
    ice: ice.stage,
    sagAt,
    layout,
    plates: plates(),
    actions,
    score,
    nowMs: t,
    rewindK,
    spectating,
    cover,
  });
  if (view !== null) skateSounds(view, mePos, meBody, t);

  const secLeft = view !== null && view.phase === 'loop' ? LOOP_SEC - view.loopT : LOOP_SEC;
  ui.setHud(score, view === null ? '' : clockText(view), view?.phase === 'loop' && secLeft <= 5, copy.hudRtt(rtt.value()));
  ui.setNotice(
    centreNotice({
      joining: spectating && latest !== null && joinAtServerT !== null ? copy.joining(joinAtServerT - latest.serverT) : null,
      caption: caption !== null && t < caption.until ? caption.text : null,
      wake: wake !== null && wake.shownAt !== null && t - wake.shownAt < WAKE_MS ? wake.text : null,
      hint: hintShowing(firstPlayAt, t) ? `${copy.goalLine()}\n${copy.controlsLine()}` : null,
      portrait: portraitPhone() ? copy.turnPhone() : null,
    }),
  );
  ui.setStatus(statusLine);
  ui.setTags(tagLines());
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

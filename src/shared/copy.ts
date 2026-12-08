import { LOOPS_PER_SET } from './constants.ts';
import type { Afterlife } from './protocol.ts';

/*
 * Every on-screen string. Short and plain: no em dashes, no emoji. Numbers passed in must be real
 * counters; nothing here makes one up.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "3 h 12 min", or "42 min" under an hour ("m" would read as metres). Rounds down. */
export function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / MINUTE_MS));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

/** "12 min" under an hour (at least 1), "9 h" under two days, "3 d" after that. Rounds down. */
export function formatAgo(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(1, Math.floor(ms / MINUTE_MS))} min`;
  if (ms < 2 * DAY_MS) return `${Math.floor(ms / HOUR_MS)} h`;
  return `${Math.floor(ms / DAY_MS)} d`;
}

/**
 * Wall-clock time somewhere, like "4:12 am". tzOffsetMin is minutes EAST of UTC (UTC+7 is +420),
 * the opposite sign to JS Date.getTimezoneOffset.
 */
export function formatLocalTime(atMs: number, tzOffsetMin: number): string {
  const d = new Date(atMs + tzOffsetMin * MINUTE_MS);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function woke(sleptMs: number): string {
  return `The pond was asleep for ${formatDuration(sleptMs)}. You woke it.`;
}

export function awake(upMs: number): string {
  return `The pond has been awake ${formatDuration(upMs)}.`;
}

/** n is the 1-based loop number. */
export function loopCaption(n: number): string {
  return `Loop ${n}/${LOOPS_PER_SET}. The pond remembers.`;
}

/** localTime is when the run was recorded, at the recording owner's clock (see formatLocalTime). */
export function tagRecording(agoMs: number, localTime: string, country: string | null): string {
  const where = country === null ? '' : ` · ${country}`;
  return `real player${where} · recorded ${formatAgo(agoMs)} ago · ${localTime} their time`;
}

/** Only for a bot seat when the layout's recording pool is known to be empty. */
export function tagBot(): string {
  return 'bot · the pool is still small';
}

/** A bot seat when recordings exist but none could take it (or the pool has not loaded yet). */
export function tagBotPlain(): string {
  return 'bot';
}

/** A rival seat that is another person playing right now. */
export function tagLive(): string {
  return 'real player · here now';
}

type RevealTruth =
  | { kind: 'recording'; createdAt: number; tzOffsetMin: number; country: string | null }
  | { kind: 'bot'; poolEmpty: boolean }
  | { kind: 'human' };

/** The tag for one RevealInfo entry. A recording is dated and timed by its owner's clock, never the viewer's. */
export function revealTag(info: RevealTruth, nowMs: number): string {
  if (info.kind === 'bot') return info.poolEmpty ? tagBot() : tagBotPlain();
  if (info.kind === 'human') return tagLive();
  return tagRecording(nowMs - info.createdAt, formatLocalTime(info.createdAt, info.tzOffsetMin), info.country);
}

export function trap(name: string): string {
  return `TRAP · you sank ${name}`;
}

/** n is the number of presents lost (shown with a minus sign, left out when nothing was lost). */
export function selfDrown(n: number): string {
  return n === 0 ? 'You drowned yourself.' : `You drowned yourself. −${Math.abs(n)}`;
}

export function selfDelivered(n: number): string {
  return `Your past self delivered it again. +${n}`;
}

/** best and worst are 1-based loop numbers; selves is how many loops the human played this set. */
export function results(total: number, best: number, worst: number, selves: number = LOOPS_PER_SET): string {
  if (selves <= 1) return `You delivered ${total}.`;
  // Nothing delivered, or every self tied: there is no best or worst to name.
  if (total === 0 || best === worst) return `Your ${selves} selves delivered ${total}.`;
  return `Your ${selves} selves delivered ${total}. Best self: L${best}. Worst self: L${worst}.`;
}

/** Show only when setEnd says a recording was saved (SetEndSummary.recorded); otherwise show nothing. */
export function afterlifeLine(): string {
  return 'Your run is now a recording. The next person who skates here meets you.';
}

export function returnLine(a: Afterlife): string {
  const base =
    `While you were gone, your echo skated in ${plural(a.ponds, 'pond', 'ponds')}. ` +
    `It stole ${plural(a.stolen, 'present', 'presents')} and was drowned ${plural(a.drowned, 'time', 'times')}.`;
  return a.gold === null ? base : `${base} It took the gold from someone at ${a.gold.atLocalTime} their time.`;
}

/** sec is the wait left; shown as m:ss, rounded up so it never reads 0:00 early. */
export function joining(sec: number): string {
  const s = Math.max(0, Math.ceil(sec - 1e-9));
  return `Joining in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function moved(): string {
  return 'The pond moved. New ice.';
}

/** n is the 1-based loop number; secLeft counts down, shown as m:ss rounded up. */
export function loopClock(n: number, secLeft: number): string {
  const s = Math.max(0, Math.ceil(secLeft - 1e-9));
  return `LOOP ${n}/${LOOPS_PER_SET} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Points banked this set, counted from the server's deliver events. */
export function hudScore(n: number): string {
  return `SCORE ${n}`;
}

export function hudRtt(ms: number | null): string {
  return ms === null ? 'RTT --' : `RTT ${Math.round(ms)} ms`;
}

/** This tab's seat was taken over by a newer tab; it does not reconnect. */
export function otherTab(): string {
  return 'Playing in another tab.';
}

export function pondFull(retrySec: number): string {
  return `The pond is full. Trying again in ${retrySec} s.`;
}

export function reconnecting(): string {
  return 'Lost the pond. Reconnecting.';
}

export function grabButton(): string {
  return 'GRAB';
}

/** A rival's name with its reveal tag, and the initials they signed their run with, if any. */
export function nameTag(name: string, tag: string, initials: string | null): string {
  return initials === null ? `${name} · ${tag}` : `${name} · ${tag} · signed ${initials}`;
}

/** Stands in for a name the roster does not have (yet). */
export function someone(): string {
  return 'someone';
}

export function skateButton(): string {
  return 'Skate';
}

export function signPrompt(): string {
  return 'Sign your echo';
}

export function signButton(): string {
  return 'Sign';
}

export function skipButton(): string {
  return 'Skip';
}

export function deleteLetter(): string {
  return 'Delete';
}

export function signed(initials: string): string {
  return `Signed ${initials}.`;
}

export function soundOn(): string {
  return 'Sound on';
}

export function soundOff(): string {
  return 'Sound off';
}

export function gameName(): string {
  return 'Echo Pond';
}

/** The corner link on the title screen to the how-it-works page. */
export function howLink(): string {
  return 'How it works';
}

/** The plate over one of your echoes: the loop it replays, 1-based. */
export function echoLabel(loop: number): string {
  return `L${loop}`;
}

/** How to play, on the title and briefly at the start of the first loop. */
export function goalLine(): string {
  return 'Grab presents. Bring them to your sled.';
}

export function controlsLine(): string {
  return 'Move: WASD or drag. Tug: hold Space or GRAB.';
}

/** A phone held upright shows the pond too small to play. */
export function turnPhone(): string {
  return 'Turn your phone sideways.';
}

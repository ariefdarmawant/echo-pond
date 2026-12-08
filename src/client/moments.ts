import type { RevealInfo } from '../shared/protocol.ts';

/*
 * Timing for what the server tells us happened. The hub sends a flush as JSON messages followed by
 * the snapshot that shows their result, so a message is stamped with the serverT of the next
 * snapshot and released when the drawn (interpolated) world reaches that time. A mime ring, a
 * banner or a sound then lands on the frame where the body is seen doing it. No DOM here.
 */

export class WorldClockQueue<T> {
  private held: T[] = [];
  private queue: { at: number; item: T }[] = [];

  /** A message that arrived since the last snapshot. */
  hold(item: T): void {
    this.held.push(item);
  }

  /** A snapshot arrived: everything held belongs to its time (seconds, serverT). */
  stamp(serverT: number): void {
    for (const item of this.held) this.queue.push({ at: serverT, item });
    this.held = [];
  }

  /** Removes and returns, in arrival order, what is due once the drawn world is at serverT. */
  due(serverT: number): T[] {
    let n = 0;
    while (n < this.queue.length && (this.queue[n] as { at: number }).at <= serverT) n++;
    if (n === 0) return [];
    return this.queue.splice(0, n).map((e) => e.item);
  }

  /** Everything, stamped or not. */
  drain(): T[] {
    const out = [...this.queue.map((e) => e.item), ...this.held];
    this.queue = [];
    this.held = [];
    return out;
  }

  clear(): void {
    this.queue = [];
    this.held = [];
  }
}

/** Reveal tags flip one by one this far apart. */
export const TAG_FLIP_GAP_MS = 600;

const sameTruth = (a: RevealInfo, b: RevealInfo): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * When each seat's tag flips. Seats already showing the same truth are left alone. The rivals the
 * viewer saw mime go first (in the order seen), the rest follow by seat, TAG_FLIP_GAP_MS apart.
 */
export function revealSchedule(
  infos: RevealInfo[],
  seenBodyIds: number[],
  shown: ReadonlyMap<number, RevealInfo>,
  startMs: number,
): { info: RevealInfo; at: number }[] {
  const fresh = infos.filter((i) => {
    const before = shown.get(i.seat);
    return before === undefined || !sameTruth(before, i);
  });
  const rank = (i: RevealInfo): number => {
    const k = seenBodyIds.indexOf(i.bodyId);
    return k < 0 ? seenBodyIds.length : k;
  };
  return [...fresh]
    .sort((a, b) => rank(a) - rank(b) || a.seat - b.seat)
    .map((info, k) => ({ info, at: startMs + k * TAG_FLIP_GAP_MS }));
}

/**
 * Where the page's own wake line (GET /api/hello) goes. It can arrive after Skate was pressed
 * (most likely on a cold start, the only time there is a "You woke it" line): then it is shown on
 * the pond instead, unless a line is already there.
 */
export function wakeLineTarget(titleShown: boolean, pondLineShown: boolean): 'title' | 'pond' | null {
  if (titleShown) return 'title';
  return pondLineShown ? null : 'pond';
}

/** How long the goal and controls hint stays up once the player first skates. */
export const HINT_MS = 6000;

/** firstPlayAt: when the player's first loop started on screen, or null if it has not yet. */
export function hintShowing(firstPlayAt: number | null, nowMs: number): boolean {
  return firstPlayAt !== null && nowMs >= firstPlayAt && nowMs - firstPlayAt < HINT_MS;
}

export interface NoticeParts {
  joining: string | null;
  caption: string | null;
  wake: string | null;
  hint: string | null;
  portrait: string | null;
}

/** The centre notice: a countdown or loop caption alone; otherwise the wake line and the hint together. */
export function centreNotice(n: NoticeParts): string | null {
  if (n.joining !== null) return n.joining;
  if (n.caption !== null) return n.caption;
  const lines = [n.wake, n.hint].filter((l): l is string => l !== null);
  if (lines.length > 0) return lines.join('\n');
  return n.portrait;
}

import { GOLD_VALUE, REVEAL_FALLBACK_SEC } from '../shared/constants.ts';
import type { Layout } from '../shared/layouts.ts';
import type { RevealInfo } from '../shared/protocol.ts';
import type { Recording } from '../shared/types.ts';

/*
 * The reveal is directed, not hoped for. The seat most likely to prove itself is the stranger whose
 * recording goes for the gold: if the visitor took the gold first, that echo reaches for nothing.
 * Its tag flips first. The beat itself fires in loop 2 on the first mime the visitor's camera
 * caught, or at REVEAL_FALLBACK_SEC into loop 2 if none did.
 */

export type { RevealInfo };

/** Present id of the layout's gold for a loop (ids are 1..N in drop order), or null if it has none. */
export function goldPresentId(layout: Layout): number | null {
  const i = layout.drops.findIndex((d) => d.value === GOLD_VALUE);
  return i < 0 ? null : i + 1;
}

/** The stranger whose recording scoops the layout's gold earliest; ties keep list order. Null if none goes for it. */
export function pickRevealSeat(strangers: { seat: number; rec: Recording }[], layout: Layout): number | null {
  const gold = goldPresentId(layout);
  if (gold === null) return null;
  let best: { seat: number; t: number } | null = null;
  for (const { seat, rec } of strangers) {
    for (const e of rec.events) {
      if (e.kind !== 'scoop' || e.presentId !== gold) continue;
      if (best === null || e.t < best.t) best = { seat, t: e.t };
    }
  }
  return best?.seat ?? null;
}

/** What sits in a rival seat right now, as the pond knows it. */
export type SeatTruth =
  | { seat: number; bodyId: number; kind: 'human' }
  | { seat: number; bodyId: number; kind: 'bot'; poolEmpty: boolean }
  | { seat: number; bodyId: number; kind: 'stranger'; rec: Recording };

/** One seat's reveal entry. */
export function seatInfo(s: SeatTruth): RevealInfo {
  if (s.kind === 'human') return { seat: s.seat, bodyId: s.bodyId, kind: 'human' };
  if (s.kind === 'bot') return { seat: s.seat, bodyId: s.bodyId, kind: 'bot', poolEmpty: s.poolEmpty };
  const r = s.rec;
  return {
    seat: s.seat,
    bodyId: s.bodyId,
    kind: 'recording',
    createdAt: r.createdAt,
    tzOffsetMin: r.tzOffsetMin,
    country: r.country,
    initials: r.initials,
  };
}

/** The reveal for one viewer: every rival seat's truth, the gold-chasing stranger first, the rest by seat. */
export function revealInfo(rivals: SeatTruth[], layout: Layout): RevealInfo[] {
  const bySeat = [...rivals].sort((a, b) => a.seat - b.seat);
  const strangers = bySeat.flatMap((s) => (s.kind === 'stranger' ? [{ seat: s.seat, rec: s.rec }] : []));
  const first = pickRevealSeat(strangers, layout);
  const ordered = [...bySeat.filter((s) => s.seat === first), ...bySeat.filter((s) => s.seat !== first)];
  return ordered.map(seatInfo);
}

/** loopIndex is 0-based, so loop 2 is index 1. */
export function revealDue(loopIndex: number, loopT: number, mimeInViewThisLoop: boolean): boolean {
  return loopIndex === 1 && (mimeInViewThisLoop || loopT >= REVEAL_FALLBACK_SEC);
}

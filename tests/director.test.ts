import { describe, expect, it } from 'vitest';
import { GOLD_VALUE, REVEAL_FALLBACK_SEC } from '../src/shared/constants';
import { LAYOUTS } from '../src/shared/layouts';
import type { Layout } from '../src/shared/layouts';
import { pickRevealSeat, revealDue } from '../src/server/director';
import type { RecordedEvent, Recording } from '../src/shared/types';

const layout = LAYOUTS[0] as Layout;
const goldId = layout.drops.findIndex((d) => d.value === GOLD_VALUE) + 1;

function rec(id: string, events: RecordedEvent[]): Recording {
  return {
    id, layoutId: layout.id, visitorId: `v-${id}`, createdAt: 0, tzOffsetMin: 0, country: null, initials: null,
    frames: new Int16Array([400, 400]), events,
  };
}

describe('pickRevealSeat', () => {
  it('picks the stranger who scoops gold earliest', () => {
    const strangers = [
      { seat: 1, rec: rec('late', [{ t: 2, kind: 'scoop', presentId: 1 }, { t: 29, kind: 'scoop', presentId: goldId }]) },
      { seat: 3, rec: rec('early', [{ t: 26.5, kind: 'scoop', presentId: goldId }]) },
      { seat: 4, rec: rec('none', [{ t: 10, kind: 'scoop', presentId: 2 }]) },
    ];
    expect(goldId).toBeGreaterThan(0);
    expect(pickRevealSeat(strangers, layout)).toBe(3);
  });

  it('null when no stranger goes for gold', () => {
    const strangers = [
      { seat: 1, rec: rec('a', [{ t: 2, kind: 'scoop', presentId: 1 }, { t: 3, kind: 'deliver' }]) },
      // A spill-minted present can carry an id above the layout's; it is not the layout's gold.
      { seat: 2, rec: rec('b', [{ t: 5, kind: 'scoop', presentId: layout.drops.length + 1 }]) },
    ];
    expect(pickRevealSeat(strangers, layout)).toBeNull();
    expect(pickRevealSeat([], layout)).toBeNull();
  });

  it('null on a layout with no gold', () => {
    const plain: Layout = { ...layout, drops: layout.drops.filter((d) => d.value !== GOLD_VALUE) };
    const strangers = [{ seat: 1, rec: rec('a', [{ t: 26, kind: 'scoop', presentId: goldId }]) }];
    expect(pickRevealSeat(strangers, plain)).toBeNull();
  });
});

describe('revealDue', () => {
  it('revealDue on first in-view mime in loop 2 only', () => {
    expect(revealDue(1, 4, true)).toBe(true);
    expect(revealDue(1, 4, false)).toBe(false);
  });

  it('revealDue at REVEAL_FALLBACK_SEC in loop 2 without a mime', () => {
    expect(revealDue(1, REVEAL_FALLBACK_SEC - 0.01, false)).toBe(false);
    expect(revealDue(1, REVEAL_FALLBACK_SEC, false)).toBe(true);
    expect(revealDue(1, REVEAL_FALLBACK_SEC + 3, false)).toBe(true);
  });

  it('never in loop 1 or 3', () => {
    for (const loopIndex of [0, 2]) {
      expect(revealDue(loopIndex, 4, true)).toBe(false);
      expect(revealDue(loopIndex, REVEAL_FALLBACK_SEC + 1, false)).toBe(false);
      expect(revealDue(loopIndex, REVEAL_FALLBACK_SEC + 1, true)).toBe(false);
    }
  });
});

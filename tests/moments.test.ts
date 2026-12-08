import { describe, expect, it } from 'vitest';
import { HINT_MS, TAG_FLIP_GAP_MS, WorldClockQueue, centreNotice, hintShowing, revealSchedule, wakeLineTarget } from '../src/client/moments';
import type { RevealInfo } from '../src/shared/protocol';

describe('WorldClockQueue', () => {
  it('holds messages until the next snapshot, then releases them when the drawn world reaches its time', () => {
    const q = new WorldClockQueue<string>();
    q.hold('mime');
    q.hold('trap');
    // Nothing is due before a snapshot has stamped them, however late the clock.
    expect(q.due(99)).toEqual([]);
    q.stamp(10.05);
    expect(q.due(9.97)).toEqual([]);
    expect(q.due(10.05)).toEqual(['mime', 'trap']);
    expect(q.due(11)).toEqual([]);
  });

  it('keeps arrival order across stamps and only releases what is due', () => {
    const q = new WorldClockQueue<string>();
    q.hold('a');
    q.stamp(1);
    q.stamp(1.05); // a snapshot with nothing before it
    q.hold('b');
    q.stamp(1.1);
    q.hold('c');
    q.stamp(1.15);
    expect(q.due(1.12)).toEqual(['a', 'b']);
    expect(q.due(1.2)).toEqual(['c']);
  });

  it('drain hands back everything at once, held ones included, for a tab back from the background', () => {
    const q = new WorldClockQueue<string>();
    q.hold('a');
    q.stamp(1);
    q.hold('b');
    expect(q.drain()).toEqual(['a', 'b']);
    expect(q.due(5)).toEqual([]);
  });

  it('clear forgets everything (a new connection starts a new clock)', () => {
    const q = new WorldClockQueue<string>();
    q.hold('a');
    q.stamp(1);
    q.hold('b');
    q.clear();
    q.stamp(2);
    expect(q.due(5)).toEqual([]);
  });
});

const rec = (seat: number, bodyId: number): RevealInfo => ({ seat, bodyId, kind: 'recording', createdAt: 1, tzOffsetMin: 0, country: null, initials: null });
const bot = (seat: number, bodyId: number): RevealInfo => ({ seat, bodyId, kind: 'bot', poolEmpty: true });

describe('revealSchedule', () => {
  it('flips the rival you saw mime first, then the rest by seat, TAG_FLIP_GAP_MS apart', () => {
    const infos = [rec(1, 11), bot(4, 14), rec(3, 13), rec(2, 12)];
    const out = revealSchedule(infos, [13], new Map(), 1000);
    expect(out.map((e) => [e.info.seat, e.at])).toEqual([
      [3, 1000],
      [1, 1000 + TAG_FLIP_GAP_MS],
      [2, 1000 + 2 * TAG_FLIP_GAP_MS],
      [4, 1000 + 3 * TAG_FLIP_GAP_MS],
    ]);
    expect(TAG_FLIP_GAP_MS).toBe(600);
  });

  it('skips seats already showing the same truth and flips a corrected seat', () => {
    const shown = new Map<number, RevealInfo>([[1, rec(1, 11)], [2, rec(2, 12)]]);
    const out = revealSchedule([rec(1, 11), bot(2, 22)], [], shown, 50);
    expect(out.map((e) => [e.info.seat, e.info.kind, e.at])).toEqual([[2, 'bot', 50]]);
  });

  it('ignores seen bodies that are not in the reveal', () => {
    const out = revealSchedule([rec(2, 12)], [99, 12], new Map(), 0);
    expect(out.map((e) => e.info.seat)).toEqual([2]);
  });
});

describe('the page wake line', () => {
  it('goes on the title while it is up, otherwise on the pond unless a line was already shown there', () => {
    expect(wakeLineTarget(true, false)).toBe('title');
    expect(wakeLineTarget(false, false)).toBe('pond');
    expect(wakeLineTarget(false, true)).toBeNull();
  });
});

describe('the first-loop hint', () => {
  it('shows for HINT_MS from the moment the player first skates, and never before', () => {
    expect(HINT_MS).toBe(6000);
    expect(hintShowing(null, 1000)).toBe(false);
    expect(hintShowing(1000, 1000)).toBe(true);
    expect(hintShowing(1000, 1000 + HINT_MS - 1)).toBe(true);
    expect(hintShowing(1000, 1000 + HINT_MS)).toBe(false);
  });
});

describe('centreNotice', () => {
  const none = { joining: null, caption: null, wake: null, hint: null, portrait: null };

  it('a joining countdown or a loop caption takes the whole notice', () => {
    expect(centreNotice({ ...none, joining: 'Joining in 0:12', wake: 'w', hint: 'h' })).toBe('Joining in 0:12');
    expect(centreNotice({ ...none, caption: 'Loop 2/3.', wake: 'w', hint: 'h' })).toBe('Loop 2/3.');
  });

  it('the wake line and the hint share it, one line each, so neither hides the other', () => {
    expect(centreNotice({ ...none, wake: 'The pond was asleep.', hint: 'Grab presents.' })).toBe('The pond was asleep.\nGrab presents.');
    expect(centreNotice({ ...none, hint: 'Grab presents.', portrait: 'Turn your phone sideways.' })).toBe('Grab presents.');
    expect(centreNotice({ ...none, portrait: 'Turn your phone sideways.' })).toBe('Turn your phone sideways.');
    expect(centreNotice(none)).toBeNull();
  });
});

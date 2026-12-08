import { describe, expect, it } from 'vitest';
import { MAX_HUMANS_PER_POND, MAX_PONDS } from '../src/shared/constants';
import { assignPond } from '../src/server/lobby';

const pond = (id: string, humans: number) => ({ id, humans, free: MAX_HUMANS_PER_POND - humans });

describe('assignPond', () => {
  it('prefers the pond with most humans and a free seat', () => {
    expect(assignPond([pond('a', 1), pond('b', 4), pond('c', 6), pond('d', 2)])).toBe('b');
  });

  it('keeps the first of equally full ponds', () => {
    expect(assignPond([pond('a', 3), pond('b', 3)])).toBe('a');
  });

  it("the 7th human gets 'new'", () => {
    expect(assignPond([pond('a', 6)])).toBe('new');
    expect(assignPond([])).toBe('new');
  });

  it('reuses an empty pond before opening a new one', () => {
    expect(assignPond([pond('a', 6), pond('b', 0)])).toBe('b');
  });

  it("returns 'full' at MAX_PONDS", () => {
    const all = Array.from({ length: MAX_PONDS }, (_, i) => pond(`p${i}`, 6));
    expect(assignPond(all)).toBe('full');
    const oneSeat = all.map((p, i) => (i === 7 ? pond(p.id, 5) : p));
    expect(assignPond(oneSeat)).toBe('p7');
  });

  it('never picks a pond reporting no free seat', () => {
    expect(assignPond([{ id: 'a', humans: 2, free: 0 }])).toBe('new');
  });
});

import { describe, expect, it } from 'vitest';
import { textWidth, wrapAtSeparators } from '../src/client/art/font';

describe('wrapAtSeparators', () => {
  const tag = 'Gus · real player · Portugal · recorded 9 h ago · 2:14 am their time';

  it('breaks only between " · " parts, never inside one', () => {
    const lines = wrapAtSeparators(tag, 90).split('\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(l.startsWith('·') || l.endsWith('·')).toBe(false);
    expect(lines.join(' · ')).toBe(tag);
    for (const l of lines) if (l.includes(' · ')) expect(textWidth(l)).toBeLessThanOrEqual(90);
  });

  it('keeps a short tag on one line', () => {
    expect(wrapAtSeparators('Bo · bot', 200)).toBe('Bo · bot');
  });
});

import { describe, expect, it } from 'vitest';
import { VIEW_MARGIN_PX, inView } from '../src/client/camera';
import type { Rect } from '../src/client/camera';

const cam: Rect = { x: 100, y: 50, w: 200, h: 120 };

describe('camera', () => {
  it('inView is true inside the camera rect with a 16 px margin and false outside', () => {
    expect(VIEW_MARGIN_PX).toBe(16);
    expect(inView(cam, { x: 200, y: 110 })).toBe(true);
    // On the margin line: fully on screen.
    expect(inView(cam, { x: 116, y: 66 })).toBe(true);
    expect(inView(cam, { x: 284, y: 154 })).toBe(true);
    // Inside the rect but within 16 px of an edge: half cut off, not seen.
    expect(inView(cam, { x: 115, y: 110 })).toBe(false);
    expect(inView(cam, { x: 200, y: 155 })).toBe(false);
    // Outside.
    expect(inView(cam, { x: 50, y: 110 })).toBe(false);
    expect(inView(cam, { x: 200, y: 400 })).toBe(false);
  });

  it('a rect smaller than two margins sees nothing', () => {
    expect(inView({ x: 0, y: 0, w: 20, h: 20 }, { x: 10, y: 10 })).toBe(false);
  });
});

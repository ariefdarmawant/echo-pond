import type { Vec } from '../shared/types.ts';

/*
 * What the viewer can see, in pond pixels. The whole pond is always on screen (letterboxed), so the
 * camera is the pond rect; a point counts as seen only VIEW_MARGIN_PX inside it, where a skater is
 * fully drawn rather than cut by the edge. No DOM here.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const VIEW_MARGIN_PX = 16;

export function inView(camera: Rect, pos: Vec): boolean {
  return (
    pos.x >= camera.x + VIEW_MARGIN_PX &&
    pos.x <= camera.x + camera.w - VIEW_MARGIN_PX &&
    pos.y >= camera.y + VIEW_MARGIN_PX &&
    pos.y <= camera.y + camera.h - VIEW_MARGIN_PX
  );
}

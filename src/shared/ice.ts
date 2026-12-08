import { BREAK_LOAD, CELL_PX, GREY_LOAD, GRID_H, GRID_W, HAIRLINE_LOAD, SAG_SEC } from './constants.ts';
import type { Vec } from './types.ts';

export const IceStage = { White: 0, Hairline: 1, Grey: 2, Sagging: 3, Hole: 4 } as const;
export type IceStage = (typeof IceStage)[keyof typeof IceStage];

export interface Ice {
  w: number;
  h: number;
  load: Float32Array;
  stage: Uint8Array;
  /** Time the sag began, or NOT_STAMPED until the next stepIce call stamps it. */
  sagStart: Float32Array;
  /** 1 = shore ice: takes load up to Grey for the look of it, but never sags or breaks. */
  protected: Uint8Array;
}

const NOT_STAMPED = -1;
const EPS = 1e-9;

/** Load-units per second a body of the given mass puts on its cell. Superlinear, so a laden body wears ice far faster than an idle one. */
export function loadRate(mass: number): number {
  return mass * mass;
}

export function createIce(w: number, h: number): Ice {
  const n = w * h;
  return {
    w,
    h,
    load: new Float32Array(n),
    stage: new Uint8Array(n),
    sagStart: new Float32Array(n).fill(NOT_STAMPED),
    protected: new Uint8Array(n),
  };
}

/** Adds `load` load-units per second for `dt` seconds. Holes and sagging cells take no further load; protected cells stop at Grey. */
export function applyLoad(ice: Ice, cell: number, load: number, dt: number): void {
  if (cell < 0 || cell >= ice.load.length) return;
  const stage = ice.stage[cell] as IceStage;
  if (stage === IceStage.Hole || stage === IceStage.Sagging) return;
  const shore = ice.protected[cell] === 1;
  const total = (ice.load[cell] as number) + load * dt;
  // Shore ice stops counting at BREAK_LOAD so it never wraps or drifts; it shows Grey at most.
  ice.load[cell] = shore ? Math.min(total, BREAK_LOAD) : total;
  if (total >= BREAK_LOAD && !shore) ice.stage[cell] = IceStage.Sagging;
  else if (total >= GREY_LOAD) ice.stage[cell] = IceStage.Grey;
  else if (total >= HAIRLINE_LOAD) ice.stage[cell] = IceStage.Hairline;
}

/** Stamps new sags with `now` and returns cells whose sag has run SAG_SEC and just became holes. */
export function stepIce(ice: Ice, now: number): number[] {
  const holes: number[] = [];
  for (let cell = 0; cell < ice.stage.length; cell++) {
    if (ice.stage[cell] !== IceStage.Sagging) continue;
    const start = ice.sagStart[cell] as number;
    if (start === NOT_STAMPED) {
      ice.sagStart[cell] = now;
    } else if (now >= start + SAG_SEC - EPS) {
      ice.stage[cell] = IceStage.Hole;
      holes.push(cell);
    }
  }
  return holes;
}

export function stageAt(ice: Ice, cell: number): IceStage {
  return (ice.stage[cell] ?? IceStage.White) as IceStage;
}

/** Grid cell index under a pixel position, clamped to the grid. */
export function cellOf(pos: Vec): number {
  const col = Math.min(GRID_W - 1, Math.max(0, Math.floor(pos.x / CELL_PX)));
  const row = Math.min(GRID_H - 1, Math.max(0, Math.floor(pos.y / CELL_PX)));
  return row * GRID_W + col;
}

/** Marks cells as unbreakable shore ice until the next resetIce. Cells off the grid are ignored. */
export function protectCells(ice: Ice, cells: number[]): void {
  for (const cell of cells) {
    if (Number.isInteger(cell) && cell >= 0 && cell < ice.protected.length) ice.protected[cell] = 1;
  }
}

export function resetIce(ice: Ice): void {
  ice.load.fill(0);
  ice.stage.fill(IceStage.White);
  ice.sagStart.fill(NOT_STAMPED);
  ice.protected.fill(0);
}

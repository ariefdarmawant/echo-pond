import { CELL_PX, GOLD_VALUE, GRID_H, GRID_W, SLED_RADIUS_PX } from './constants.ts';
import { cellOf } from './ice.ts';
import type { Present, Vec } from './types.ts';

export interface Drop {
  t: number;
  pos: Vec;
  value: 1 | 5;
}

export interface Layout {
  id: string;
  name: string;
  /** One per seat; index i is seat i's sled. */
  sleds: Vec[];
  /** Index i is where seat i's body starts, beside its own sled. */
  spawns: Vec[];
  /** Fixed schedule, ascending by t. Identical every loop and every set. */
  drops: Drop[];
}

const v = (x: number, y: number): Vec => ({ x, y });
const drop = (t: number, x: number, y: number): Drop => ({ t, pos: v(x, y), value: 1 });
const gold = (t: number, x: number, y: number): Drop => ({ t, pos: v(x, y), value: GOLD_VALUE });

/* Pond is 640 x 384 px. Drops sit on cell centres, 2+ cells from every edge and 3+ cells from every sled. */

/** Sleds spread around the whole shore; presents arrive at a steady two-second beat. */
const MILL_POND: Layout = {
  id: 'mill-pond',
  name: 'Mill Pond',
  sleds: [v(112, 16), v(320, 16), v(528, 16), v(624, 192), v(528, 368), v(320, 368), v(112, 368), v(16, 192)],
  spawns: [v(112, 44), v(320, 44), v(528, 44), v(596, 192), v(528, 340), v(320, 340), v(112, 340), v(44, 192)],
  drops: [
    drop(2, 200, 104),
    drop(4, 440, 264),
    drop(6, 120, 232),
    drop(8, 520, 120),
    drop(10, 328, 104),
    drop(12, 328, 296),
    drop(14, 72, 136),
    drop(16, 568, 248),
    drop(18, 200, 312),
    drop(20, 456, 72),
    drop(22, 248, 184),
    gold(25, 328, 200),
    drop(27, 440, 328),
    drop(29, 72, 312),
    drop(31, 584, 56),
    drop(32, 168, 56),
  ],
};

/** Two teams of sleds face each other across the water; presents fall in pairs, one from each side. */
const BELL_HOLLOW: Layout = {
  id: 'bell-hollow',
  name: 'Bell Hollow',
  sleds: [v(16, 56), v(16, 136), v(16, 216), v(16, 296), v(624, 88), v(624, 168), v(624, 248), v(624, 328)],
  spawns: [v(44, 56), v(44, 136), v(44, 216), v(44, 296), v(596, 88), v(596, 168), v(596, 248), v(596, 328)],
  drops: [
    drop(1.5, 200, 72),
    drop(2, 440, 312),
    drop(6, 120, 184),
    drop(6.5, 520, 216),
    drop(10, 296, 56),
    drop(10.5, 344, 328),
    drop(14, 168, 264),
    drop(14.5, 472, 104),
    drop(18, 248, 152),
    drop(18.5, 392, 248),
    drop(22, 120, 328),
    drop(22.5, 536, 56),
    gold(26, 328, 200),
    drop(30, 232, 336),
    drop(30.5, 424, 72),
  ],
};

/** Sleds staggered along the long top and bottom shores; a quiet start, then a late flurry. */
const LONG_LAKE: Layout = {
  id: 'long-lake',
  name: 'Long Lake',
  sleds: [v(88, 16), v(232, 16), v(376, 16), v(520, 16), v(152, 368), v(296, 368), v(440, 368), v(584, 368)],
  spawns: [v(88, 44), v(232, 44), v(376, 44), v(520, 44), v(152, 340), v(296, 340), v(440, 340), v(584, 340)],
  drops: [
    drop(3, 72, 200),
    drop(7, 568, 168),
    drop(11, 168, 120),
    drop(14, 488, 280),
    drop(17, 264, 296),
    drop(19, 408, 104),
    drop(21, 88, 296),
    drop(22, 584, 88),
    drop(23.5, 200, 232),
    drop(24.5, 472, 184),
    gold(27, 328, 168),
    drop(28, 136, 72),
    drop(29, 552, 312),
    drop(30, 360, 296),
    drop(31, 264, 88),
    drop(32, 440, 232),
    drop(32.5, 88, 152),
    drop(33, 600, 248),
  ],
};

export const LAYOUTS: Layout[] = [MILL_POND, BELL_HOLLOW, LONG_LAKE];

/**
 * Present ids are owned by the layout for the loop: 1..N in drop order. Overflow presents minted
 * later by step() use max(id) + 1, which stays above these.
 */
export function presentsForLoop(layout: Layout): Present[] {
  return layout.drops.map((d, i) => ({
    id: i + 1,
    pos: { x: d.pos.x, y: d.pos.y },
    value: d.value,
    state: 'falling',
    landAt: d.t,
  }));
}

/**
 * Shore ice for a layout: every cell a sled's delivery reach touches (within SLED_RADIUS_PX), and
 * each spawn's cell with its 8 neighbours. Bodies start and bank there every loop, so it never breaks.
 */
export function shoreCells(layout: Layout): number[] {
  const cells = new Set<number>();
  for (const s of layout.spawns) {
    const c = cellOf(s);
    const col = c % GRID_W;
    const row = Math.floor(c / GRID_W);
    for (let r = Math.max(0, row - 1); r <= Math.min(GRID_H - 1, row + 1); r++) {
      for (let k = Math.max(0, col - 1); k <= Math.min(GRID_W - 1, col + 1); k++) cells.add(r * GRID_W + k);
    }
  }
  const reach = Math.ceil(SLED_RADIUS_PX / CELL_PX);
  for (const s of layout.sleds) {
    const c = cellOf(s);
    const col = c % GRID_W;
    const row = Math.floor(c / GRID_W);
    for (let r = Math.max(0, row - reach); r <= Math.min(GRID_H - 1, row + reach); r++) {
      for (let k = Math.max(0, col - reach); k <= Math.min(GRID_W - 1, col + reach); k++) {
        // Distance from the sled to the nearest point of the cell.
        const nx = Math.min(Math.max(s.x, k * CELL_PX), (k + 1) * CELL_PX);
        const ny = Math.min(Math.max(s.y, r * CELL_PX), (r + 1) * CELL_PX);
        if (Math.hypot(nx - s.x, ny - s.y) <= SLED_RADIUS_PX) cells.add(r * GRID_W + k);
      }
    }
  }
  return [...cells].sort((a, b) => a - b);
}

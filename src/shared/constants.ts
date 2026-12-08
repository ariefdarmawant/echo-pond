export const SIM_HZ = 30;
export const SNAPSHOT_HZ = 20;
export const RECORD_HZ = 10;

export const LOOP_SEC = 35;
export const LOOPS_PER_SET = 3;
export const REWIND_SEC = 2;
export const RESULTS_SEC = 6;

export const STRANGER_SEATS = 5;
export const MAX_HUMANS_PER_POND = 6;
export const MAX_PONDS = 12;
export const SEAT_HOLD_SEC = 15;

export const SAG_SEC = 0.7;
export const MIN_WARNING_SEC = 0.35;

export const GOLD_VALUE = 5;
export const REVEAL_FALLBACK_SEC = 30;
export const BOT_PERCEPTION_MS = 220;

export const CELL_PX = 16;
export const GRID_W = 40;
export const GRID_H = 24;

/*
 * Ice tunables. Units: mass is in "bodies" (one empty body = 1). Load is in
 * load-units; a body standing on a cell adds loadRate(mass) load-units per
 * second to it (see ice.ts), accumulated as rate * dt, never decaying in a set.
 *
 * With loadRate(m) = m^2, a body carrying 6 presents (mass 3.1) adds 9.61/s:
 * Grey after 1.25 s, Sagging after 4.4 s. A lone empty body adds 1/s: Hairline
 * after 5 s, Grey after 12 s, and 35 s of standing still stays below BREAK_LOAD.
 */
export const BODY_MASS = 1;
export const PRESENT_MASS = 0.35;
export const HAIRLINE_LOAD = 5;
export const GREY_LOAD = 12;
export const BREAK_LOAD = 42;

/*
 * Skating tunables. Positions are pond pixels, velocity px/s, acceleration px/s^2.
 * An empty body accelerates at ACCEL_PX_S2; a laden one at ACCEL_PX_S2 / (1 + stack * PRESENT_MASS),
 * so a body carrying 6 presents turns at under a third of the rate. Friction is exponential
 * drag: velocity is multiplied by exp(-FRICTION_PER_SEC * dt) every step.
 */
export const ACCEL_PX_S2 = 640;
export const FRICTION_PER_SEC = 2.5;
export const MAX_SPEED_PX_S = 120;
/** Distance (px, centre to centre) within which a body scoops a lying present. */
export const SCOOP_REACH_PX = 14;
/** Distance (px) from sledPos within which a body banks what it carries. */
export const SLED_RADIUS_PX = 22;

/*
 * Tug tunables. A body holding grab within TUG_REACH of a laden body tugs it; the tug breaks
 * once the target is beyond TUG_REACH * 1.5. While it lasts, TUG_LOAD extra mass sits on the
 * cell under the tugger and under the target (summed with their own mass, then loadRate'd), so
 * an empty tugger plus a one-present target put 4.8/s and 6.5/s on their cells: a 3 s tug
 * leaves both at Grey. Releasing flings the target away from the releaser at
 * FLING_MAX * tension px/s, where tension reaches 1 after TUG_FULL_SEC of tugging.
 */
export const TUG_REACH = 28;
export const TUG_LOAD = 1.2;
export const TUG_FULL_SEC = 1.5;
export const FLING_MAX = 240;
/** A fall within this many seconds of a release is blamed on the releaser. */
export const FLING_BLAME_SEC = 2;

/** How far ahead (s) of its own clock an echo aims along its recording, so it leads rather than trails the path. */
export const ECHO_LOOKAHEAD_SEC = 0.15;

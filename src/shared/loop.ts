const MAX_CATCH_UP_STEPS = 5;

/**
 * Turns wall-clock time into a count of whole fixed steps. The first call only
 * sets the baseline. The accumulator is kept in ms*hz so whole steps are exact
 * integers, and after a stall the backlog is dropped rather than replayed.
 */
export function createFixedStep(hz: number): { advance(nowMs: number): number } {
  let last: number | null = null;
  let acc = 0; // ms * hz; one step = 1000 units

  return {
    advance(nowMs) {
      if (last === null) {
        last = nowMs;
        return 0;
      }
      acc += Math.max(0, nowMs - last) * hz;
      last = nowMs;
      const steps = Math.floor(acc / 1000);
      if (steps > MAX_CATCH_UP_STEPS) {
        acc = 0;
        return MAX_CATCH_UP_STEPS;
      }
      acc -= steps * 1000;
      return steps;
    },
  };
}

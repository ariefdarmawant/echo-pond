import type { PondSnapshot } from '../shared/codec.ts';

/*
 * The rewind is a tape: the drawn world is recorded through each loop, and during the 2 s rewind it
 * plays backwards, so skaters glide back to their sleds, fallers rise out of the water and presents
 * fly up to the sky. The ice is not on the tape: holes stay. No DOM here.
 */

/** Loop seconds between recorded frames. */
export const TAPE_STEP_SEC = 0.1;

type Frame = Pick<PondSnapshot, 'loopT' | 'bodies' | 'presents'>;

export class Tape {
  private frames: Frame[] = [];
  private loop: number | null = null;

  get size(): number {
    return this.frames.length;
  }

  /** Records the drawn world during a loop; a new loop index starts a new tape. */
  record(v: PondSnapshot): void {
    if (v.phase !== 'loop') return;
    if (this.loop !== v.loopIndex) {
      this.frames = [];
      this.loop = v.loopIndex;
    }
    const last = this.frames[this.frames.length - 1];
    if (last !== undefined && v.loopT < last.loopT + TAPE_STEP_SEC - 1e-6) return;
    this.frames.push({ loopT: v.loopT, bodies: v.bodies, presents: v.presents });
  }

  /** k = 0 is the end of the recorded loop, k = 1 its start. Null with nothing recorded. */
  play(k: number): Frame | null {
    const n = this.frames.length;
    if (n === 0) return null;
    const i = Math.round((1 - Math.min(1, Math.max(0, k))) * (n - 1));
    return this.frames[i] ?? null;
  }

  clear(): void {
    this.frames = [];
    this.loop = null;
  }
}

/** How far back the tape has run, 0 to 1, for elapsed seconds of a rewind lasting total: slow, fast, slow. */
export function rewindProgress(elapsed: number, total: number): number {
  const x = Math.min(1, Math.max(0, elapsed / total));
  return x * x * (3 - 2 * x);
}

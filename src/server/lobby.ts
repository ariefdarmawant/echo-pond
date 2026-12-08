import { MAX_PONDS } from '../shared/constants.ts';

/**
 * Where a newcomer goes: the pond with the most humans that still has a free seat (the first of
 * equals), so people end up together. An empty pond still counts, ahead of opening another one.
 * 'new' when no pond has room and the process is below MAX_PONDS, 'full' at the cap.
 */
export function assignPond(ponds: { id: string; humans: number; free: number }[]): string | 'new' | 'full' {
  let best: { id: string; humans: number } | null = null;
  for (const p of ponds) {
    if (p.free <= 0) continue;
    if (best === null || p.humans > best.humans) best = p;
  }
  if (best !== null) return best.id;
  return ponds.length < MAX_PONDS ? 'new' : 'full';
}

import { BODY_MASS, PRESENT_MASS, TUG_LOAD } from '../shared/constants.ts';
import { IceStage, cellOf } from '../shared/ice.ts';
import type { Ice } from '../shared/ice.ts';
import type { PondState } from '../shared/step.ts';
import type { Body, BodyKind } from '../shared/types.ts';

/*
 * Who made a hole. A "family" is one human plus that human's self-echoes. Every step, the load a
 * cell actually gained is split among the bodies that put it there in proportion to the mass each
 * contributed (step() sums mass per cell, then applies a superlinear rate, so a share of mass is
 * the fair share of the load). A tug's extra load under the target is the tugger's doing. When a
 * cell opens, it belongs to the family that loaded it most over the set, or to nobody if only
 * strangers and bots loaded it. Load added outside step() (none in play) is never attributed.
 */
export class HoleBlame<F> {
  private readonly before: Float32Array;
  private readonly load = new Map<number, Map<F, number>>();
  private readonly owners = new Map<number, F | null>();

  constructor(cells: number) {
    this.before = new Float32Array(cells);
  }

  /** Call right before step(). */
  beforeStep(ice: Ice): void {
    this.before.set(ice.load);
  }

  /** Call right after step(): attributes the load each cell just gained and fixes the owner of any new hole. */
  afterStep(state: PondState, familyOf: (b: Body) => F | null): void {
    const shares = new Map<number, { total: number; byFamily: Map<F, number> }>();
    const add = (cell: number, family: F | null, mass: number): void => {
      let s = shares.get(cell);
      if (s === undefined) {
        s = { total: 0, byFamily: new Map() };
        shares.set(cell, s);
      }
      s.total += mass;
      if (family !== null) s.byFamily.set(family, (s.byFamily.get(family) ?? 0) + mass);
    };
    // Bodies that fell this step were standing on a sagging cell, which takes no load, so skipping them loses nothing.
    for (const b of state.bodies) {
      if (!b.alive) continue;
      const family = familyOf(b);
      add(cellOf(b.pos), family, BODY_MASS + b.stack * PRESENT_MASS);
      if (b.tug === null) continue;
      const targetId = b.tug.targetId;
      const target = state.bodies.find((o) => o.id === targetId);
      if (target === undefined) continue;
      add(cellOf(b.pos), family, TUG_LOAD);
      add(cellOf(target.pos), family, TUG_LOAD);
    }
    for (const [cell, s] of shares) {
      const gained = (state.ice.load[cell] as number) - (this.before[cell] as number);
      if (gained <= 0 || s.total <= 0 || s.byFamily.size === 0) continue;
      let perFamily = this.load.get(cell);
      if (perFamily === undefined) {
        perFamily = new Map();
        this.load.set(cell, perFamily);
      }
      for (const [family, mass] of s.byFamily) {
        perFamily.set(family, (perFamily.get(family) ?? 0) + (gained * mass) / s.total);
      }
    }
    for (let cell = 0; cell < state.ice.stage.length; cell++) {
      if (state.ice.stage[cell] !== IceStage.Hole || this.owners.has(cell)) continue;
      this.owners.set(cell, this.heaviest(cell));
    }
  }

  /** The family a hole is attributed to; null for an unowned hole or a cell that is not a hole. */
  ownerOf(cell: number): F | null {
    return this.owners.get(cell) ?? null;
  }

  private heaviest(cell: number): F | null {
    let best: F | null = null;
    let bestLoad = 0;
    for (const [family, load] of this.load.get(cell) ?? []) {
      if (load > bestLoad) {
        best = family;
        bestLoad = load;
      }
    }
    return best;
  }
}

/**
 * What a fall means for the humans. A stranger echo or bot sinking is a trap by the family that
 * flung it (the closer cause) or else the family that owns the hole. A self-echo sinking in a hole
 * its own family made is a self-drown. Every other fall is just a fall.
 */
export function fallConsequence<F>(f: {
  victim: BodyKind;
  victimFamily: F | null;
  holeOwner: F | null;
  flungBy: F | null;
}): { kind: 'trap' | 'selfDrown'; by: F } | null {
  if (f.victim === 'stranger-echo' || f.victim === 'bot') {
    const by = f.flungBy ?? f.holeOwner;
    return by === null ? null : { kind: 'trap', by };
  }
  if (f.victim === 'self-echo' && f.victimFamily !== null && f.holeOwner === f.victimFamily) {
    return { kind: 'selfDrown', by: f.victimFamily };
  }
  return null;
}

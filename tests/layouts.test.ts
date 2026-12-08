import { describe, expect, it } from 'vitest';
import { CELL_PX, GOLD_VALUE, GRID_H, GRID_W, LOOP_SEC, SLED_RADIUS_PX } from '../src/shared/constants.ts';
import { cellOf } from '../src/shared/ice.ts';
import { LAYOUTS, presentsForLoop, shoreCells } from '../src/shared/layouts.ts';

const W = GRID_W * CELL_PX;
const H = GRID_H * CELL_PX;
const EDGE = 2 * CELL_PX;
const SLED_CLEARANCE = 3 * CELL_PX;

describe('layouts', () => {
  it('there are exactly 3 layouts', () => {
    expect(LAYOUTS).toHaveLength(3);
    expect(new Set(LAYOUTS.map((l) => l.id)).size).toBe(3);
    expect(new Set(LAYOUTS.map((l) => l.name)).size).toBe(3);
  });

  it('each layout has 8 sleds near the shore and 8 spawns beside their own sled', () => {
    for (const l of LAYOUTS) {
      expect(l.sleds).toHaveLength(8);
      expect(l.spawns).toHaveLength(8);
      l.sleds.forEach((s, i) => {
        const nearShore = s.x <= EDGE || s.x >= W - EDGE || s.y <= EDGE || s.y >= H - EDGE;
        expect(nearShore, `${l.id} sled ${i}`).toBe(true);
        expect(s.x).toBeGreaterThanOrEqual(0);
        expect(s.x).toBeLessThanOrEqual(W);
        expect(s.y).toBeGreaterThanOrEqual(0);
        expect(s.y).toBeLessThanOrEqual(H);
        const sp = l.spawns[i]!;
        expect(Math.hypot(sp.x - s.x, sp.y - s.y), `${l.id} spawn ${i}`).toBeLessThanOrEqual(CELL_PX * 3);
        expect(sp.x).toBeGreaterThanOrEqual(0);
        expect(sp.x).toBeLessThanOrEqual(W);
        expect(sp.y).toBeGreaterThanOrEqual(0);
        expect(sp.y).toBeLessThanOrEqual(H);
      });
    }
  });

  it('each layout has 14 to 18 drops inside the loop', () => {
    for (const l of LAYOUTS) {
      expect(l.drops.length).toBeGreaterThanOrEqual(14);
      expect(l.drops.length).toBeLessThanOrEqual(18);
      for (const d of l.drops) {
        expect(d.t).toBeGreaterThanOrEqual(1);
        expect(d.t).toBeLessThanOrEqual(33);
        expect(d.t).toBeLessThan(LOOP_SEC);
      }
    }
  });

  it('each layout has exactly one gold drop worth GOLD_VALUE, landing between 20 and 30 s in the middle third', () => {
    for (const l of LAYOUTS) {
      const golds = l.drops.filter((d) => d.value !== 1);
      expect(golds, l.id).toHaveLength(1);
      const g = golds[0]!;
      expect(g.value).toBe(GOLD_VALUE);
      expect(g.t).toBeGreaterThanOrEqual(20);
      expect(g.t).toBeLessThanOrEqual(30);
      expect(g.pos.x).toBeGreaterThanOrEqual(W / 3);
      expect(g.pos.x).toBeLessThanOrEqual((2 * W) / 3);
      expect(g.pos.y).toBeGreaterThanOrEqual(H / 3);
      expect(g.pos.y).toBeLessThanOrEqual((2 * H) / 3);
    }
  });

  it('every drop lands inside the pond and on a cell away from sleds', () => {
    for (const l of LAYOUTS) {
      for (const d of l.drops) {
        expect(d.pos.x).toBeGreaterThanOrEqual(EDGE);
        expect(d.pos.x).toBeLessThanOrEqual(W - EDGE);
        expect(d.pos.y).toBeGreaterThanOrEqual(EDGE);
        expect(d.pos.y).toBeLessThanOrEqual(H - EDGE);
        for (const s of l.sleds) {
          expect(Math.hypot(d.pos.x - s.x, d.pos.y - s.y), `${l.id} drop at ${d.t}`).toBeGreaterThanOrEqual(
            SLED_CLEARANCE,
          );
        }
      }
    }
  });

  it('presentsForLoop is identical across calls', () => {
    for (const l of LAYOUTS) {
      expect(presentsForLoop(l)).toEqual(presentsForLoop(l));
    }
  });

  it('presentsForLoop returns fresh falling presents with ids 1..N in drop order', () => {
    for (const l of LAYOUTS) {
      const a = presentsForLoop(l);
      const b = presentsForLoop(l);
      expect(a).not.toBe(b);
      expect(a[0]).not.toBe(b[0]);
      expect(a[0]!.pos).not.toBe(b[0]!.pos);
      expect(a).toHaveLength(l.drops.length);
      a.forEach((p, i) => {
        const d = l.drops[i]!;
        expect(p.id).toBe(i + 1);
        expect(p.state).toBe('falling');
        expect(p.landAt).toBe(d.t);
        expect(p.pos).toEqual(d.pos);
        expect(p.value).toBe(d.value);
        expect(p.carrierId).toBeUndefined();
      });
      for (let i = 1; i < a.length; i++) expect(a[i]!.landAt).toBeGreaterThanOrEqual(a[i - 1]!.landAt);
    }
  });

  it('mutating one loop does not leak into the next', () => {
    const l = LAYOUTS[0]!;
    const a = presentsForLoop(l);
    a[0]!.state = 'banked';
    a[0]!.pos.x = -1;
    const b = presentsForLoop(l);
    expect(b[0]!.state).toBe('falling');
    expect(b[0]!.pos.x).toBe(l.drops[0]!.pos.x);
  });

  it('shore cells cover every spawn with its 8 neighbours and every cell within SLED_RADIUS of a sled', () => {
    for (const layout of LAYOUTS) {
      const shore = new Set(shoreCells(layout));
      for (const s of layout.spawns) {
        const c = cellOf(s);
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const col = (c % GRID_W) + dc;
            const row = Math.floor(c / GRID_W) + dr;
            if (col < 0 || col >= GRID_W || row < 0 || row >= GRID_H) continue;
            expect(shore.has(row * GRID_W + col)).toBe(true);
          }
        }
      }
      for (let cell = 0; cell < GRID_W * GRID_H; cell++) {
        const x0 = (cell % GRID_W) * CELL_PX;
        const y0 = Math.floor(cell / GRID_W) * CELL_PX;
        const nearSled = layout.sleds.some((s) => {
          const nx = Math.min(Math.max(s.x, x0), x0 + CELL_PX);
          const ny = Math.min(Math.max(s.y, y0), y0 + CELL_PX);
          return Math.hypot(nx - s.x, ny - s.y) <= SLED_RADIUS_PX;
        });
        if (nearSled) expect(shore.has(cell)).toBe(true);
      }
      // The middle of the pond, where the gold lands, stays breakable.
      const gold = layout.drops.find((d) => d.value === GOLD_VALUE);
      expect(shore.has(cellOf(gold?.pos ?? { x: 320, y: 192 }))).toBe(false);
      expect(shore.size).toBeLessThan((GRID_W * GRID_H) / 4);
    }
  });
});

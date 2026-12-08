import { describe, expect, it } from 'vitest';
import {
  BODY_MASS,
  BREAK_LOAD,
  GREY_LOAD,
  GRID_H,
  GRID_W,
  HAIRLINE_LOAD,
  MIN_WARNING_SEC,
  PRESENT_MASS,
  SAG_SEC,
  SIM_HZ,
} from '../src/shared/constants';
import {
  IceStage,
  applyLoad,
  cellOf,
  createIce,
  loadRate,
  protectCells,
  resetIce,
  stageAt,
  stepIce,
} from '../src/shared/ice';

const CELL = 5 * GRID_W + 7;

describe('ice', () => {
  it('load accumulates through stages', () => {
    const ice = createIce(GRID_W, GRID_H);
    expect(stageAt(ice, CELL)).toBe(IceStage.White);
    applyLoad(ice, CELL, HAIRLINE_LOAD + 0.01, 1);
    expect(stageAt(ice, CELL)).toBe(IceStage.Hairline);
    applyLoad(ice, CELL, GREY_LOAD, 1);
    expect(stageAt(ice, CELL)).toBe(IceStage.Grey);
  });

  it('breaking sags for SAG_SEC before the hole', () => {
    const ice = createIce(GRID_W, GRID_H);
    applyLoad(ice, CELL, BREAK_LOAD + 0.01, 1);
    expect(stageAt(ice, CELL)).toBe(IceStage.Sagging);
    expect(stepIce(ice, 1)).toEqual([]);
    expect(stepIce(ice, 1 + SAG_SEC - 0.01)).toEqual([]);
    expect(stageAt(ice, CELL)).toBe(IceStage.Sagging);
    expect(stepIce(ice, 1 + SAG_SEC)).toEqual([CELL]);
    expect(stageAt(ice, CELL)).toBe(IceStage.Hole);
  });

  it('sag warning is at least MIN_WARNING_SEC', () => {
    expect(SAG_SEC).toBeGreaterThanOrEqual(MIN_WARNING_SEC);
  });

  it('holes persist until resetIce', () => {
    const ice = createIce(GRID_W, GRID_H);
    applyLoad(ice, CELL, BREAK_LOAD + 1, 1);
    stepIce(ice, 1);
    stepIce(ice, 1 + SAG_SEC);
    expect(stepIce(ice, 5)).toEqual([]);
    applyLoad(ice, CELL, 100, 1);
    expect(stepIce(ice, 6)).toEqual([]);
    expect(stageAt(ice, CELL)).toBe(IceStage.Hole);

    applyLoad(ice, CELL + 1, HAIRLINE_LOAD + 1, 1);
    resetIce(ice);
    expect(stageAt(ice, CELL)).toBe(IceStage.White);
    expect(stageAt(ice, CELL + 1)).toBe(IceStage.White);
    applyLoad(ice, CELL + 1, 0.01, 1);
    expect(stageAt(ice, CELL + 1)).toBe(IceStage.White);
  });

  it('cellOf maps pixel positions to grid cells', () => {
    expect(cellOf({ x: 17, y: 33 })).toBe(2 * GRID_W + 1);
    expect(cellOf({ x: -5, y: -5 })).toBe(0);
    expect(cellOf({ x: 9999, y: 9999 })).toBe(GRID_W * GRID_H - 1);
  });

  it('a body carrying 6 presents reaches Grey within 2 s and breaks in 4-6 s', () => {
    const ice = createIce(GRID_W, GRID_H);
    const rate = loadRate(BODY_MASS + 6 * PRESENT_MASS);
    let greyAt = -1;
    let sagAt = -1;
    for (let i = 1; i <= SIM_HZ * 10 && sagAt < 0; i++) {
      applyLoad(ice, CELL, rate, 1 / SIM_HZ);
      const stage = stageAt(ice, CELL);
      if (greyAt < 0 && stage >= IceStage.Grey) greyAt = i / SIM_HZ;
      if (stage === IceStage.Sagging) sagAt = i / SIM_HZ;
    }
    expect(greyAt).toBeGreaterThan(0);
    expect(greyAt).toBeLessThanOrEqual(2);
    expect(sagAt).toBeGreaterThanOrEqual(4);
    expect(sagAt).toBeLessThanOrEqual(6);
  });

  it('a lone empty body standing still for 35 s never breaks', () => {
    const ice = createIce(GRID_W, GRID_H);
    const rate = loadRate(BODY_MASS);
    for (let i = 0; i < 35 * SIM_HZ; i++) applyLoad(ice, CELL, rate, 1 / SIM_HZ);
    expect(stageAt(ice, CELL)).toBeLessThan(IceStage.Sagging);
  });

  it('protected cells load up to Grey but never sag or break', () => {
    const ice = createIce(GRID_W, GRID_H);
    const open = CELL + 1;
    protectCells(ice, [CELL]);
    const rate = loadRate(BODY_MASS + 6 * PRESENT_MASS);
    const dt = 1 / SIM_HZ;
    for (let i = 0; i < 35 * SIM_HZ; i++) {
      applyLoad(ice, CELL, rate, dt);
      applyLoad(ice, open, rate, dt);
      stepIce(ice, (i + 1) * dt);
      expect(stageAt(ice, CELL)).toBeLessThanOrEqual(IceStage.Grey);
    }
    expect(stageAt(ice, CELL)).toBe(IceStage.Grey);
    expect(stageAt(ice, open)).toBe(IceStage.Hole);
  });

  it('resetIce clears the protection', () => {
    const ice = createIce(GRID_W, GRID_H);
    protectCells(ice, [CELL]);
    resetIce(ice);
    applyLoad(ice, CELL, BREAK_LOAD + 1, 1);
    expect(stageAt(ice, CELL)).toBe(IceStage.Sagging);
  });

  it('protectCells ignores cells off the grid', () => {
    const ice = createIce(GRID_W, GRID_H);
    expect(() => protectCells(ice, [-1, GRID_W * GRID_H, CELL])).not.toThrow();
    applyLoad(ice, CELL, BREAK_LOAD + 1, 1);
    expect(stageAt(ice, CELL)).toBe(IceStage.Grey);
  });
});

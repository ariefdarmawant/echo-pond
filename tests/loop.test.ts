import { expect, test } from 'vitest';
import { createFixedStep } from '../src/shared/loop';

test('fixed step counts whole 1/30 s steps', () => {
  const s = createFixedStep(30);
  s.advance(0);
  expect(s.advance(100)).toBe(3); // 100 ms = 3 steps (33.3 ms each), remainder kept
  expect(s.advance(110)).toBe(0);
  expect(s.advance(140)).toBe(1);
});

test('caps catch-up at 5 steps after a stall', () => {
  const s = createFixedStep(30);
  s.advance(0);
  expect(s.advance(2000)).toBe(5);
});

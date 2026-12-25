import { expect, it } from 'vitest';
import { taxInPrice } from './till-tax';

it.each([
  [118_000, 0.18, 18_000],
  [59_000, 0.18, 9_000],
  [11_800, 0.18, 1_800],
  [10_000, 0, 0],
  [0, 0.18, 0],
  // 9.99 / 1.18 = 8.466…, 0.01 / 1.18 = 0.0084…
  [999, 0.18, 152],
  [1, 0.18, 0],
  [10_000, 0.105, 950],
])('takes the tax out of %i cents at %d', (cents, rate, tax) => {
  expect(taxInPrice(cents, rate)).toBe(tax);
});

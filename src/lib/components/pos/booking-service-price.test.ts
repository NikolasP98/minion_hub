import { describe, expect, it } from 'vitest';
import { sameCheckoutServiceBasis } from './booking-service-price';

describe('booked checkout service amount', () => {
  it('accepts equivalent exact amounts and never changes the line amount', () => {
    expect(sameCheckoutServiceBasis('900.00', 900, '900.0')).toBe(true);
    expect(sameCheckoutServiceBasis(0, '0.00', 0)).toBe(true);
  });

  it.each([
    ['900.004', '900.00', '900.00'],
    ['900.00', '899.999', '900.00'],
    ['900.00', '900.00', '900.001'],
    ['900.00', '900.01', '900.00'],
    ['900.00', '900.00', '850.00'],
    [null, '900.00', '900.00'],
  ])('refuses a different or unproven unit basis (%s → %s, agreed %s)', (old, next, agreed) => {
    expect(sameCheckoutServiceBasis(old, next, agreed)).toBe(false);
  });
});

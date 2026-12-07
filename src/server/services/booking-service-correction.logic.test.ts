import { describe, expect, it } from 'vitest';
import {
  admitCorrectionPrice,
  correctionWindow,
  planCorrectionStock,
} from './booking-service-correction.logic';

describe('booking service correction price', () => {
  const line = { unitPrice: '900.00', qty: '1', discount: '50.00', total: '850.00' };

  it('preserves an already sold target without requiring agreement with the current catalog', () => {
    expect(admitCorrectionPrice({ line, alreadyTarget: true, targetUnitPrice: '1200.00' })).toEqual(
      { unitPrice: '900.00', discount: '50.00', total: '850.00' },
    );
  });

  it('preserves the frozen unit basis and allocated discount for a same-price substitution', () => {
    expect(admitCorrectionPrice({ line, alreadyTarget: false, targetUnitPrice: '900' })).toEqual({
      unitPrice: '900.00',
      discount: '50.00',
      total: '850.00',
    });
  });

  it.each(['850.00', '900.01', '900.006', null])(
    'does not infer same effective price from a different or unverified unit basis (%s)',
    (targetUnitPrice) =>
      expect(() => admitCorrectionPrice({ line, alreadyTarget: false, targetUnitPrice })).toThrow(
        expect.objectContaining({ code: 'price_change_not_allowed' }),
      ),
  );
});

describe('booking service correction window', () => {
  const start = new Date('2026-12-01T17:00:00.000Z');
  it('measures exact elapsed hours from the start, with FACES seven days and default one day', () => {
    expect(correctionWindow(start, new Date('2026-12-02T17:00:00.000Z'), 24)).toBe(true);
    expect(correctionWindow(start, new Date('2026-12-02T17:00:00.001Z'), 24)).toBe(false);
    expect(correctionWindow(start, new Date('2026-12-08T17:00:00.000Z'), 168)).toBe(true);
    expect(correctionWindow(start, new Date('2026-11-30T17:00:00.000Z'), 168)).toBe(false);
  });
});

describe('booking service correction stock decisions', () => {
  const a = [{ itemId: 'a', warehouseId: 'w', qty: '1' }];
  const b = [{ itemId: 'b', warehouseId: 'w', qty: '1' }];

  it('reverses the original but retains a replacement that already issued the exact recipe', () => {
    expect(
      planCorrectionStock({
        mode: 'adopt',
        completed: true,
        original: { id: 'out', quantities: a },
        replacement: { id: 'already-correct', quantities: b },
        recipe: b,
      }),
    ).toEqual({ reverse: 'out', issue: false, retain: 'already-correct', reserve: false });
  });

  it('changes the open reservation without moving stock', () => {
    expect(
      planCorrectionStock({
        mode: 'in_place',
        completed: false,
        original: null,
        replacement: null,
        recipe: b,
      }),
    ).toEqual({ reverse: null, issue: false, retain: null, reserve: true });
  });

  it('reverses a proven wrong posted issue and plans one new issue', () => {
    expect(
      planCorrectionStock({
        mode: 'in_place',
        completed: true,
        original: { id: 'out', quantities: a },
        replacement: null,
        recipe: b,
      }),
    ).toEqual({ reverse: 'out', issue: true, retain: null, reserve: false });
  });

  it('will not replace an already-posted but incorrect replacement', () => {
    expect(() =>
      planCorrectionStock({
        mode: 'adopt',
        completed: true,
        original: null,
        replacement: { id: 'ambiguous', quantities: a },
        recipe: b,
      }),
    ).toThrow(expect.objectContaining({ code: 'manual_review' }));
  });
});

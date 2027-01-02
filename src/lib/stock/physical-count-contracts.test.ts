import { describe, expect, it } from 'vitest';
import { admitRelationships } from '../modules/relationships';
import {
  countNotificationRelationships,
  physicalCountEventSchema,
  enterCountLines,
  nextCountDue,
  normalizeCountQuantity,
  stockCountRelationships,
} from './physical-count-contracts';

describe('physical count contracts', () => {
  it('rejects unknown event versions and undeclared data', () => {
    expect(
      physicalCountEventSchema.safeParse({ type: 'stock.physical_count.due', schemaVersion: 2 })
        .success,
    ).toBe(false);
  });
  it('requires a compatible declared synchronous read and due event', () => {
    expect(admitRelationships(countNotificationRelationships, []).available).toBe(false);
    expect(
      admitRelationships(countNotificationRelationships, [stockCountRelationships]).available,
    ).toBe(true);
    // Stock's direct use of the notice projection is declared and provided too.
    expect(admitRelationships(stockCountRelationships, []).missing).toEqual([
      'notifications.count_notice.project',
      'notifications.count_notice.resolve',
    ]);
    expect(
      admitRelationships(stockCountRelationships, [countNotificationRelationships]).available,
    ).toBe(true);
    expect(
      admitRelationships(countNotificationRelationships, [
        { publishes: [{ id: 'stock.physical_count.due', version: 2 }] },
      ]).available,
    ).toBe(false);
    expect(
      admitRelationships({ consumes: [{ id: 'future', version: 1, required: false }] }, [])
        .available,
    ).toBe(true);
  });
  it('coalesces missed periods into one future boundary anchored at the old due time', () => {
    expect(nextCountDue(new Date('2026-01-01Z'), 7, new Date('2026-01-27Z')).toISOString()).toBe(
      '2026-01-29T00:00:00.000Z',
    );
  });
  it('preserves exact six-decimal counts and refuses negative, exponent and excess precision', () => {
    expect(normalizeCountQuantity('12.340000')).toBe('12.34');
    for (const value of ['-1', '1e2', 'NaN', '0.0000001', '01', ''])
      expect(() => normalizeCountQuantity(value)).toThrow();
  });
  it('requires every selected item once and preserves the server snapshot', () => {
    const line = { itemId: 'i', name: 'Item', uom: 'unit', systemQty: '8', countedQty: null };
    expect(enterCountLines([line], [{ itemId: 'i', quantity: '7' }])[0]).toEqual({
      ...line,
      countedQty: '7',
    });
    expect(() => enterCountLines([line], [])).toThrow('count_selection_mismatch');
    expect(() => enterCountLines([line], [{ itemId: 'other', quantity: '7' }])).toThrow(
      'count_selection_mismatch',
    );
  });
});

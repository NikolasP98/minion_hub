import { describe, expect, it } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { shortageText } from './stock-shortage';

const item = { itemName: 'Widget', requested: 0.3, available: 0.1 };
const line = (sold: number, deducted: number, missing: number) =>
  m.pos_stock_short_item({ name: 'Widget', sold, deducted, missing });

describe('shortageText', () => {
  it('names what was sold, deducted and missing', () => {
    expect(shortageText({ message: '', entryId: 'e', items: [{ ...item, deducted: 0.1 }] })).toBe(
      line(0.3, 0.1, 0.2),
    );
  });
  it('reads a warning stored before partial deduction as nothing deducted', () => {
    expect(shortageText({ message: '', items: [item] })).toBe(line(0.3, 0, 0.3));
  });
  it('claims no deduction when the movement itself failed, or nothing was short', () => {
    expect(shortageText({ message: 'x', items: [{ ...item, deducted: 0.1 }] })).toBeNull();
    expect(shortageText({ message: 'x' })).toBeNull();
    expect(shortageText(null)).toBeNull();
  });
});

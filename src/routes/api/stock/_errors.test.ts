import { describe, expect, it } from 'vitest';
import { StockError } from '$server/services/stock.service';
import { handleStockError } from './_errors';

describe('handleStockError', () => {
  it('throws an HttpError whose body has message, error and code', () => {
    try {
      handleStockError(new StockError('not a draft', 'not_draft'));
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({
        status: 409,
        body: { message: 'not a draft', error: 'not a draft', code: 'not_draft' },
      });
    }
  });

  it('preserves the stock refusal details needed by the exchange client', () => {
    const details = { item: 'Example item', itemId: 'example', onHand: 1, requested: 2 };
    try {
      handleStockError(new StockError('insufficient stock', 'negative_stock', details));
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({
        status: 409,
        body: {
          message: 'insufficient stock',
          error: 'insufficient stock',
          code: 'negative_stock',
          details,
        },
      });
    }
  });

  it.each(['exchange_party_required', 'exchange_needs_both_sides', 'exchange_item_both_sides'])(
    'preserves the exchange refusal status for %s',
    (code) => {
      try {
        handleStockError(new StockError('invalid exchange', code));
        expect.unreachable();
      } catch (e) {
        expect(e).toMatchObject({
          status: 422,
          body: { message: 'invalid exchange', error: 'invalid exchange', code },
        });
      }
    },
  );

  it('re-throws anything else untouched', () => {
    const boom = new Error('boom');
    expect(() => handleStockError(boom)).toThrow(boom);
  });
});

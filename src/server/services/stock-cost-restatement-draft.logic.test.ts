import { describe, expect, it } from 'vitest';
import {
  draftPayloadHash,
  refuseClosedPeriods,
  validateDraftCommand,
  verifyDraftBasis,
  type DraftBasis,
  type DraftCommand,
} from './stock-cost-restatement-draft.logic';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const h = '0'.repeat(64);
const due = '2026-11-01T04:45:00Z'; // October in Lima
const cmd: DraftCommand = {
  operationKey: u(9),
  sourceHash: h,
  policyHash: h,
  reviewHash: h,
  reviewRef: 'approved-fixture',
  reason: 'Supplier invoice',
  scope: [
    {
      itemId: u(1),
      receiptId: u(2),
      receiptLineId: u(3),
      fileId: 'source',
      fileSha256: h,
      approvedRate: '2.10987654',
    },
  ],
  changes: [
    { kind: 'line', key: u(3), before: ['7.1205'], after: ['2.10987654'] },
    {
      kind: 'ledger',
      key: '9007199254740993',
      before: ['14.2410', '7.1205'],
      after: ['4.21975308', '2.10987654'],
    },
  ],
};
const basis: DraftBasis = {
  version: 'stock-cost-source-v4',
  timezone: 'America/Lima',
  items: [
    {
      id: u(1),
      uom: 'unit',
      is_stock_item: true,
      archived_at: null,
      valuation_method: 'moving_avg',
    },
  ],
  sibling_items: [],
  entries: [
    {
      id: u(2),
      type: 'receipt',
      status: 'submitted',
      created_at: due,
      updated_at: due,
      posted_at: due,
      physical_at: null,
      source_kind: null,
      source_id: null,
    },
  ],
  links: [
    {
      object_id: u(2),
      file_id: 'source',
      content_type: 'application/pdf',
      size_bytes: '30',
      attachment_state: 'active',
      upload_expires_at: null,
    },
  ],
  lines: [
    {
      id: u(3),
      item_id: u(1),
      entry_id: u(2),
      qty: '2',
      uom: 'unit',
      line_no: 1,
      rate: '7.1205',
      from_warehouse_id: null,
      to_warehouse_id: u(4),
    },
  ],
  ledger: [
    {
      id: '9007199254740993',
      item_id: u(1),
      entry_id: u(2),
      posted_at: due,
      warehouse_id: u(4),
      qty_delta: '2',
      qty_after: '2',
      value_delta: '14.2410',
      valuation_rate: '7.1205',
    },
  ],
  bins: [],
  warehouses: [{ id: u(4), archived_at: null }],
  accruals: [],
  counts: [],
  skips: [],
  corrections: [],
};

describe('stock cost restatement draft', () => {
  it('admits a reviewed rate with exact values, a bigserial key, and local period attribution', () => {
    validateDraftCommand(cmd);
    const months = verifyDraftBasis(cmd, basis, new Date('2026-12-07T12:00:00Z'));
    expect(months).toEqual(['2026-10', '2026-12']);
    expect(() => refuseClosedPeriods(months, ['2026-10'])).toThrow('period_locked');
    expect(() => refuseClosedPeriods(months, ['2026-11'])).not.toThrow();
  });

  it('rejects quantity fields or unrelated/duplicate keys', () => {
    const changes = structuredClone([...cmd.changes]);
    expect(() =>
      validateDraftCommand({ ...cmd, changes: [{ ...changes[0], qty: '8' } as never] }),
    ).toThrow('invalid_draft');
    expect(() => validateDraftCommand({ ...cmd, changes: [...changes, changes[0]] })).toThrow(
      'invalid_draft',
    );
    changes[0] = { ...changes[0], key: u(5) };
    expect(() => verifyDraftBasis({ ...cmd, changes }, basis, new Date())).toThrow('stale_draft');
  });

  it('does not admit corrections to realized accrual values', () => {
    expect(() =>
      validateDraftCommand({
        ...cmd,
        changes: [
          ...cmd.changes,
          { kind: 'accrual', key: u(8), before: ['8', '16', '21'], after: ['9', '18', '22'] },
        ],
      }),
    ).toThrow('invalid_draft');
  });

  it('cannot round a guarded value, reassign evidence, or claim another approved source rate', () => {
    expect(() =>
      verifyDraftBasis(
        cmd,
        { ...basis, lines: [{ ...basis.lines[0], rate: '7.12050001' }] },
        new Date(),
      ),
    ).toThrow('stale_draft');
    expect(() => verifyDraftBasis(cmd, { ...basis, links: [] }, new Date())).toThrow('stale_draft');
    const changes = [{ ...cmd.changes[0], after: ['2.1099'] }, cmd.changes[1]];
    expect(() => verifyDraftBasis({ ...cmd, changes }, basis, new Date())).toThrow('invalid_draft');
    expect(draftPayloadHash(u(1), u(2), cmd)).not.toBe(draftPayloadHash(u(1), u(3), cmd));
    expect(draftPayloadHash(u(1), u(2), cmd)).not.toBe(
      draftPayloadHash(u(1), u(2), { ...cmd, reason: 'different' }),
    );
  });
});

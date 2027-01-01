import { createHash } from 'node:crypto';
import { instantMonthKey } from '$lib/time/zoned';
import { stockDecimal } from './stock-exact-decimal';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const MAX_ITEMS = 20;
const MAX_CHANGES = 2_000;

export const draftMode = 'operational_history_preview_v4' as const;
type Kind = 'ledger' | 'line' | 'bin' | 'accrual';
type Values = readonly (string | null)[];

export type DraftScope = {
  itemId: string;
  receiptId: string;
  receiptLineId: string;
  fileId: string;
  fileSha256: string;
  approvedRate: string;
};
export type DraftChange = {
  kind: Kind;
  key: string;
  before: Values;
  after: Values;
};
export type DraftCommand = {
  operationKey: string;
  sourceHash: string;
  policyHash: string;
  reviewHash: string;
  reviewRef: string;
  reason: string;
  scope: readonly DraftScope[];
  changes: readonly DraftChange[];
};

export const stockCostSourceVersion = 'stock-cost-source-v4' as const;

type SourceItem = {
  id: string;
  uom: string;
  is_stock_item: boolean;
  archived_at: string | null;
  valuation_method: string;
};

export type DraftBasis = {
  version: typeof stockCostSourceVersion;
  items: SourceItem[];
  sibling_items: SourceItem[];
  entries: {
    id: string;
    type: string;
    status: string;
    posted_at: string | null;
    physical_at: string | null;
    created_at: string;
    updated_at: string;
    recorded_counted_at?: string | null;
    reconciliation_sha256?: string | null;
    source_kind: string | null;
    source_id: string | null;
  }[];
  ledger: {
    id: string;
    item_id: string;
    entry_id: string;
    posted_at: string;
    warehouse_id: string;
    qty_delta: string;
    qty_after: string;
    value_delta: string;
    valuation_rate: string;
  }[];
  lines: {
    id: string;
    item_id: string;
    entry_id: string;
    qty: string;
    uom: string | null;
    line_no: number;
    rate: string | null;
    from_warehouse_id: string | null;
    to_warehouse_id: string | null;
  }[];
  bins: { item_id: string; warehouse_id: string; qty: string; valuation_rate: string }[];
  warehouses: { id: string; archived_at: string | null }[];
  accruals: {
    id: string;
    item_id: string;
    warehouse_id: string;
    source: string;
    source_id: string;
    status: string;
    qty: string;
    est_unit_cost: string;
    est_value: string;
    realized_value: string | null;
    realized_entry_id: string | null;
    realized_qty: string | null;
    created_at: string;
    realized_at: string | null;
    released_at?: string | null;
    /** Ledger id behind the estimate; '0' before any movement, absent on older rows. */
    ledger_position?: string | null;
    source_created_at?: string | null;
  }[];
  links: {
    object_id: string;
    file_id: string;
    content_type: string;
    size_bytes: string;
    attachment_state: string | null;
    upload_expires_at: string | null;
  }[];
  counts: {
    id: string;
    line_id: string;
    backfill_of: string | null;
    metadata_sha256: string;
    created_by: string;
    locked_by: string | null;
    locked_at: string | null;
    adjustment_entry_id: string | null;
    counted_at: string;
    item_id: string;
    warehouse_id: string;
    status: string;
    counted_qty: string | null;
    system_qty: string | null;
  }[];
  skips: {
    id: string;
    count_line_id: string;
    entry_id: string;
    entry_line_id: string | null;
    item_id: string;
    warehouse_id: string;
    qty_delta: string;
    phase: 'submit' | 'cancel';
    physical_at: string;
    created_at: string;
    checkpoint_counted_at: string | null;
    checkpoint_locked_at: string | null;
  }[];
  corrections: { source: string | null; replacement: string | null }[];
  timezone: string | null;
};

/** Why one reservation keeps an item from being corrected. */
export type AccrualRefusal =
  | 'realized_fields_incomplete'
  | 'realized_quantity_mismatch'
  | 'realized_value_mismatch'
  | 'estimate_position_mismatch'
  | 'estimate_rate_not_found'
  | 'estimate_rate_ambiguous'
  | 'released_no_cancelled_issue'
  | 'released_reversal_missing'
  | 'released_reversal_partial'
  | 'released_other_item'
  | 'released_other_warehouse'
  | 'released_quantity_mismatch'
  | 'released_value_left';

export class DraftError extends Error {
  constructor(
    public readonly code:
      | 'forbidden'
      | 'invalid_draft'
      | 'stale_draft'
      | 'period_locked'
      | 'record_locked'
      | 'key_reuse'
      | 'reader_coverage'
      | 'unsupported_history'
      | 'unfinished_stock_work'
      | 'cost_conflict',
    public readonly reason?: AccrualRefusal,
  ) {
    super(reason ? `${code}: ${reason}` : code);
  }
}

function assert(test: unknown, code: DraftError['code'] = 'invalid_draft'): asserts test {
  if (!test) throw new DraftError(code);
}
function onlyKeys(x: object, shape: readonly string[]) {
  assert(Object.keys(x).length === shape.length && shape.every((k) => Object.hasOwn(x, k)));
}
// Runtime guard without Array.isArray's any[] narrowing of the readonly typed inputs.
const isArray = (x: unknown): boolean => Array.isArray(x);
function decimal(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 96 && DECIMAL.test(v);
}
function positive(v: unknown): v is string {
  return decimal(v) && !v.startsWith('-') && /[1-9]/.test(v);
}
function isCost(v: unknown): v is string {
  return decimal(v) && !v.startsWith('-');
}

function canonical(x: unknown): unknown {
  if (x === null || typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(canonical);
  assert(typeof x === 'object' && x !== null);
  const o = x as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, canonical(o[k])]),
  );
}
export function draftPayloadHash(org: string, actorId: string, cmd: DraftCommand): string {
  const changes = [...cmd.changes]
    .sort((a, b) => (a.kind + ':' + a.key).localeCompare(b.kind + ':' + b.key, 'en'))
    .map((c) => ({
      ...c,
      after: c.after.map((v) => (v === null ? null : stockDecimal(v).toString())),
    }));
  return createHash('sha256')
    .update(JSON.stringify(canonical({ mode: draftMode, org, actorId, ...cmd, changes })))
    .digest('hex');
}

export function validateDraftCommand(cmd: DraftCommand) {
  onlyKeys(cmd, [
    'operationKey',
    'sourceHash',
    'policyHash',
    'reviewHash',
    'reviewRef',
    'reason',
    'scope',
    'changes',
  ]);
  assert(
    UUID.test(cmd.operationKey) &&
      HASH.test(cmd.sourceHash) &&
      HASH.test(cmd.policyHash) &&
      HASH.test(cmd.reviewHash) &&
      typeof cmd.reviewRef === 'string' &&
      cmd.reviewRef.trim().length > 0 &&
      cmd.reviewRef.length <= 120 &&
      typeof cmd.reason === 'string' &&
      cmd.reason.trim().length > 0 &&
      cmd.reason.length <= 1000 &&
      isArray(cmd.scope) &&
      cmd.scope.length > 0 &&
      cmd.scope.length <= MAX_ITEMS &&
      isArray(cmd.changes) &&
      cmd.changes.length > 0 &&
      cmd.changes.length <= MAX_CHANGES,
  );
  for (const s of cmd.scope) {
    onlyKeys(s, ['itemId', 'receiptId', 'receiptLineId', 'fileId', 'fileSha256', 'approvedRate']);
    assert(
      [s.itemId, s.receiptId, s.receiptLineId].every(
        (id) => typeof id === 'string' && UUID.test(id),
      ) &&
        typeof s.fileId === 'string' &&
        /^[a-z0-9_-]{1,120}$/i.test(s.fileId) &&
        HASH.test(s.fileSha256) &&
        positive(s.approvedRate),
    );
  }
  for (const field of ['itemId', 'receiptLineId', 'receiptId'] as const) {
    assert(new Set(cmd.scope.map((s) => s[field])).size === cmd.scope.length);
  }
  const keys = new Set<string>();
  for (const c of cmd.changes) {
    onlyKeys(c, ['kind', 'key', 'before', 'after']);
    assert(['ledger', 'line', 'bin', 'accrual'].includes(c.kind) && typeof c.key === 'string');
    if (c.kind === 'ledger') assert(/^[1-9]\d{0,18}$/.test(c.key));
    else if (c.kind === 'bin')
      assert(c.key.split(':').length === 2 && c.key.split(':').every((id) => UUID.test(id)));
    else assert(UUID.test(c.key));
    const size = { ledger: 2, line: 1, bin: 1, accrual: 3 }[c.kind];
    assert(
      isArray(c.before) &&
        isArray(c.after) &&
        c.before.length === size &&
        c.after.length === size &&
        (c.kind !== 'accrual' || c.before[2] === c.after[2]) &&
        c.before.every((v, i) =>
          v === null
            ? c.kind === 'accrual' && i === 2 && c.after[i] === null
            : c.kind === 'ledger' && i === 0
              ? decimal(v) && decimal(c.after[i])
              : isCost(v) && isCost(c.after[i]),
        ) &&
        c.before.some((v, i) => v !== c.after[i]),
    );
    const key = `${c.kind}:${c.key}`;
    assert(!keys.has(key));
    keys.add(key);
  }
}

function month(value: string, tz: string): string {
  const d = new Date(value);
  assert(Number.isFinite(+d));
  return instantMonthKey(d, tz);
}

export function verifyDraftBasis(
  cmd: DraftCommand,
  basis: DraftBasis,
  time: Date,
  replayDates: readonly string[] = [],
) {
  assert(basis.version === stockCostSourceVersion, 'stale_draft');
  const items = new Map(basis.items.map((r) => [r.id, r]));
  const docs = new Map(basis.entries.map((r) => [r.id, r]));
  const rows = new Map(basis.ledger.map((r) => [r.id, r]));
  const lines = new Map(basis.lines.map((r) => [r.id, r]));
  const bins = new Map(basis.bins.map((r) => [`${r.item_id}:${r.warehouse_id}`, r]));
  const warehouses = new Map(basis.warehouses.map((w) => [w.id, w]));
  const accruals = new Map(basis.accruals.map((r) => [r.id, r]));
  const dates = new Set<string>([time.toISOString(), ...replayDates]);
  const allowed = new Map<string, { start: bigint; receiptLineId: string; rate: string }>();
  assert(basis.timezone && items.size === cmd.scope.length, 'stale_draft');
  for (const s of cmd.scope) {
    const item = items.get(s.itemId);
    const entry = docs.get(s.receiptId);
    const line = lines.get(s.receiptLineId);
    const ownRows = basis.ledger.filter(
      (x) => x.entry_id === s.receiptId && x.item_id === s.itemId && positive(x.qty_delta),
    );
    const link = basis.links.find(
      (x) =>
        x.object_id === s.receiptId &&
        x.file_id === s.fileId &&
        x.content_type === 'application/pdf' &&
        (x.attachment_state === null || x.attachment_state === 'active') &&
        (x.upload_expires_at === null || Date.parse(x.upload_expires_at) <= time.getTime()) &&
        positive(x.size_bytes),
    );
    assert(
      item &&
        item.archived_at === null &&
        item.valuation_method === 'moving_avg' &&
        entry &&
        entry.type === 'receipt' &&
        entry.status === 'submitted' &&
        entry.posted_at &&
        line &&
        line.item_id === s.itemId &&
        line.entry_id === s.receiptId &&
        line.to_warehouse_id &&
        warehouses.get(line.to_warehouse_id)?.archived_at === null &&
        line.from_warehouse_id === null &&
        link &&
        ownRows.length === 1 &&
        !basis.corrections.some((c) => c.source === s.receiptId || c.replacement === s.receiptId),
      'stale_draft',
    );
    allowed.set(s.itemId, {
      start: BigInt(ownRows[0].id),
      receiptLineId: s.receiptLineId,
      rate: s.approvedRate,
    });
    dates.add(entry.posted_at);
  }
  const receipts = new Set<string>();
  for (const c of cmd.changes) {
    let before: Values;
    let item: string;
    if (c.kind === 'ledger') {
      const r = rows.get(c.key);
      assert(
        r && allowed.has(r.item_id) && BigInt(r.id) >= allowed.get(r.item_id)!.start,
        'stale_draft',
      );
      const entry = docs.get(r.entry_id);
      assert(
        entry && ['issue', 'receipt', 'adjustment', 'transfer'].includes(entry.type),
        'stale_draft',
      );
      dates.add(r.posted_at);
      if (entry.physical_at) dates.add(entry.physical_at);
      for (const match of basis.counts.filter((x) => x.adjustment_entry_id === entry.id))
        dates.add(match.counted_at);
      before = [r.value_delta, r.valuation_rate];
      item = r.item_id;
    } else if (c.kind === 'line') {
      const l = lines.get(c.key);
      assert(l && allowed.has(l.item_id), 'stale_draft');
      const owner = allowed.get(l.item_id)!;
      if (owner.receiptLineId === l.id) {
        assert(
          c.after[0] !== null && stockDecimal(c.after[0]).compare(stockDecimal(owner.rate)) === 0,
        );
        receipts.add(l.id);
      } else {
        const ent = docs.get(l.entry_id);
        assert(
          ent &&
            ent.type === 'adjustment' &&
            ent.status === 'submitted' &&
            l.to_warehouse_id &&
            l.from_warehouse_id === null &&
            basis.ledger.some(
              (r) =>
                r.entry_id === l.entry_id &&
                r.item_id === l.item_id &&
                positive(r.qty_delta) &&
                BigInt(r.id) >= owner.start,
            ),
          'stale_draft',
        );
      }
      before = [l.rate];
      item = l.item_id;
    } else if (c.kind === 'bin') {
      const b = bins.get(c.key);
      assert(b, 'stale_draft');
      before = [b.valuation_rate];
      item = b.item_id;
    } else {
      const a = accruals.get(c.key);
      assert(a, 'stale_draft');
      dates.add(a.created_at);
      if (a.realized_at) dates.add(a.realized_at);
      before = [a.est_unit_cost, a.est_value, a.realized_value];
      item = a.item_id;
    }
    assert(
      allowed.has(item) &&
        before.length === c.before.length &&
        before.every((v, i) => v === c.before[i]),
      'stale_draft',
    );
  }
  assert(receipts.size === cmd.scope.length);
  return [...new Set([...dates].map((d) => month(d, basis.timezone!)))].sort();
}

export function refuseClosedPeriods(months: readonly string[], locked: readonly string[]) {
  assert(!months.some((p) => locked.includes(p)), 'period_locked');
}

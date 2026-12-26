import {
  type DraftBasis,
  type DraftChange,
  type DraftCommand,
  type DraftScope,
  DraftError,
  type AccrualRefusal,
  stockCostSourceVersion,
} from './stock-cost-restatement-draft.logic';
import { StockDecimal, stockDecimal as d } from './stock-exact-decimal';
import { applyLedgerDelta, computeLegValue, round4 } from './stock.logic';

import {
  groupStockSourceBy as groupBy,
  orderStockSourceRows,
  stockCostInstant as instant,
  supported,
  validateStockCostSourceClosure,
} from './stock-cost-source-closure.logic';

type Row = DraftBasis['ledger'][number];
type Entry = DraftBasis['entries'][number];
type Accrual = DraftBasis['accruals'][number];
type Count = DraftBasis['counts'][number];
type Leg = { line: DraftBasis['lines'][number]; wh: string; qty: StockDecimal };
type State = {
  qty: StockDecimal;
  rate: StockDecimal;
  postedSum: StockDecimal;
  revisedSum: StockDecimal;
};
type ReplayValue = { value: StockDecimal; rate: StockDecimal };
type ReplayMeta = {
  original: Row[];
  reverse: Set<string>;
  legs: Leg[];
  seen: number;
  nextMate: number;
};

const z = StockDecimal.zero;
const residualFloor = d('0.005');
// An old value must be either the exact nominal result or precisely the
// serialized result from the previously deployed float writer. There is no
// general numeric or CAS tolerance, including for stock quantities.
function legacyDecimal(v: number) {
  const m = String(v).match(/^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/);
  if (!m) return null;
  const [, sign, integer, fraction = '', exponent = '0'] = m;
  const digits = integer + fraction;
  const split = integer.length + Number(exponent);
  if (split <= 0) return d(sign + '0.' + '0'.repeat(-split) + digits);
  if (split >= digits.length) return d(sign + digits + '0'.repeat(split - digits.length));
  return d(sign + digits.slice(0, split) + '.' + digits.slice(split));
}
const asLegacy = (v: StockDecimal) => Number(v.toString());
const oldMoneyMatches = (actual: StockDecimal, nominal: StockDecimal, legacy?: number) =>
  qtyEqual(actual, nominal) ||
  (legacy !== undefined && legacyDecimal(legacy)?.compare(actual) === 0);
const qtyEqual = (a: StockDecimal, b: StockDecimal) => a.compare(b) === 0;
const initial = (): State => ({ qty: z, rate: z, postedSum: z, revisedSum: z });

/** Moving-average carry for both replay and forward exact cancellation. */
export function exactStockStep(
  qty: StockDecimal,
  rate: StockDecimal,
  qd: StockDecimal,
  vd: StockDecimal,
) {
  const after = qty.plus(qd);
  supported(after.sign >= 0);
  const value = qty.times(rate).plus(vd);
  const candidate = after.sign === 0 ? z : value.dividedBy(after);
  const rateAfter = candidate.sign < 0 ? rate : candidate;
  return { qty: after, rate: rateAfter, residual: value.minus(after.times(rateAfter)) };
}

function move(
  change: DraftChange[],
  kind: DraftChange['kind'],
  key: string,
  before: DraftChange['before'],
  after: DraftChange['after'],
) {
  supported(after.every((v) => v === null || v.length <= 96));
  if (
    before.some((v, i) =>
      v === null ? after[i] !== null : after[i] === null || !qtyEqual(d(v), d(after[i]!)),
    )
  )
    change.push({ kind, key, before, after });
}

// A locked count and a correct delta are not origin evidence. Support only
// the recorded backfill form, with an exactly bracketed, independently summed
// bin history at the recorded count instant before the posting.
function checkCount(
  count: Count,
  entry: Entry,
  row: Row,
  oldQty: StockDecimal,
  binRows: readonly Row[],
  docs: ReadonlyMap<string, Entry>,
) {
  const hash = /^[0-9a-f]{64}$/;
  supported(
    entry.type === 'adjustment' &&
      entry.physical_at &&
      entry.recorded_counted_at &&
      entry.reconciliation_sha256 &&
      hash.test(entry.reconciliation_sha256) &&
      count.id &&
      count.line_id &&
      count.backfill_of === entry.id &&
      count.metadata_sha256 &&
      hash.test(count.metadata_sha256) &&
      count.status === 'locked' &&
      count.created_by &&
      count.created_by === count.locked_by &&
      count.locked_at &&
      count.counted_qty !== null &&
      count.system_qty !== null,
  );
  const at = instant(count.counted_at);
  supported(
    at === instant(entry.recorded_counted_at) &&
      at === instant(entry.physical_at) &&
      at <= instant(row.posted_at) &&
      instant(count.locked_at) >= instant(row.posted_at),
  );
  let asOf = z;
  for (const other of binRows) {
    if (other.entry_id === entry.id) continue;
    const parent = docs.get(other.entry_id);
    supported(parent?.posted_at);
    const posting = instant(other.posted_at);
    // A later posting dated into the counted interval, or a leg posted between
    // count and adjustment, is outside this provable subset. With no trusted
    // temporal explanation it cannot be reconciled using the final bin.
    const sourceTime = instant(parent.physical_at ?? parent.posted_at);
    const prior = BigInt(other.id) < BigInt(row.id);
    supported(prior ? posting < at && sourceTime < at : posting > at && sourceTime > at);
    if (prior) asOf = asOf.plus(d(other.qty_delta));
  }
  const system = d(count.system_qty);
  const counted = d(count.counted_qty);
  supported(
    system.sign >= 0 &&
      counted.sign >= 0 &&
      qtyEqual(asOf, system) &&
      qtyEqual(asOf, oldQty) &&
      qtyEqual(counted.minus(system), d(row.qty_delta)) &&
      qtyEqual(counted, d(row.qty_after)),
  );
  // TODO(handoff): corroborate real backfill source records independently.
  // A metadata link and reconciled quantities prove shape, not imported facts.
  // See minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
}

/**
 * Why a released accrual that kept its realized fields does not count as zero, or null when it
 * does: its own booking's issue was cancelled and leaves no quantity and no value.
 * `rows` are all movements of that issue. Stock has no lot field; compare it here if one is added.
 */
export function undoneIssueRefusal(
  a: Accrual,
  issue: Entry | undefined,
  rows: readonly Row[],
  valueOf: (row: Row) => StockDecimal = (row) => d(row.value_delta),
): AccrualRefusal | null {
  if (
    issue?.type !== 'issue' ||
    issue.status !== 'cancelled' ||
    issue.source_kind !== a.source ||
    issue.source_id !== a.source_id ||
    a.realized_qty === null ||
    a.realized_value === null ||
    !a.realized_at ||
    !a.released_at
  )
    return 'released_no_cancelled_issue';
  const own = rows.filter((r) => r.item_id === a.item_id);
  if (!own.length) return 'released_other_item';
  if (own.some((r) => r.warehouse_id !== a.warehouse_id)) return 'released_other_warehouse';
  const total = (part: readonly Row[], of: (row: Row) => StockDecimal) =>
    part.reduce((sum, r) => sum.plus(of(r)), z);
  const quantity = (r: Row) => d(r.qty_delta);
  if (!own.some((r) => quantity(r).sign > 0)) return 'released_reversal_missing';
  if (total(own, quantity).sign !== 0) return 'released_reversal_partial';
  const issued = issuedTotals(own);
  if (!savedTotalMatches(a.realized_qty, issued.qty)) return 'released_quantity_mismatch';
  if (!savedTotalMatches(a.realized_value, issued.value)) return 'realized_value_mismatch';
  return total(own, valueOf).sign === 0 ? null : 'released_value_left';
}

/** What an issue first took: its movements up to the reversal, value-only rows included. */
function issuedTotals(rows: readonly Row[]) {
  const ordered = [...rows].sort(orderStockSourceRows);
  const back = ordered.findIndex((r) => d(r.qty_delta).sign > 0);
  const first = back < 0 ? ordered : ordered.slice(0, back);
  const sum = (of: (r: Row) => string) => ({
    exact: first.reduce((t, r) => t.minus(d(of(r))), z).rounded(4),
    legacy: round4(first.reduce((t, r) => t - Number(of(r)), 0)),
  });
  return { qty: sum((r) => r.qty_delta), value: sum((r) => r.value_delta) };
}
/** The writers store these totals at four decimals, older ones through a float sum. */
const savedTotalMatches = (saved: string, total: { exact: StockDecimal; legacy: number }) =>
  oldMoneyMatches(d(saved), total.exact, total.legacy);

/** A completed booking says how much its own issue took: per item, or per item and warehouse. */
function realizedRefusal(a: Accrual, rows: readonly Row[]): AccrualRefusal | null {
  const own = rows.filter((r) => r.item_id === a.item_id);
  const candidates = [own, own.filter((r) => r.warehouse_id === a.warehouse_id)]
    .filter((part) => part.length)
    .map(issuedTotals)
    .filter((t) => savedTotalMatches(a.realized_qty!, t.qty));
  if (!candidates.length) return 'realized_quantity_mismatch';
  return candidates.some((t) => savedTotalMatches(a.realized_value!, t.value))
    ? null
    : 'realized_value_mismatch';
}

const realizedFields = (a: Accrual) => [
  a.realized_entry_id,
  a.realized_qty,
  a.realized_value,
  a.realized_at,
];
const wasRealized = (a: Accrual) => realizedFields(a).some((v) => v !== null);

/** A frozen estimate may be older than its row, never newer than the row plus a lock wait. */
const estimateSlack = 60_000_000n; // microseconds

/**
 * The movements an estimate can rest on; null stands for "before any movement". A row with a saved
 * position has exactly one. An older row has every movement between its booking and the row itself
 * that left the estimate's rate: it is usable when they all lead to one corrected rate.
 * Returns undefined when the estimate cannot depend on the corrected receipt.
 */
function estimateBasis(
  a: Accrual,
  history: readonly Row[],
  receiptAt: bigint,
  startId: bigint,
): (Row | null)[] | undefined {
  const estimate = d(a.est_unit_cost);
  const fits = (r: Row | null) => oldMoneyMatches(estimate, r ? d(r.valuation_rate) : z);
  const touches = (r: Row | null) => r !== null && BigInt(r.id) >= startId;
  if (a.ledger_position != null) {
    const row = history.find((r) => r.id === a.ledger_position) ?? null;
    if ((!row && a.ledger_position !== '0') || !fits(row))
      throw new DraftError('unsupported_history', 'estimate_position_mismatch');
    return touches(row) ? [row] : undefined;
  }
  // Ledger and row times are transaction starts, so either side may commit a little later.
  const until = instant(a.created_at) + estimateSlack;
  if (until < receiptAt) return undefined;
  const since = a.source_created_at ? instant(a.source_created_at) - estimateSlack : null;
  const possible = [null, ...history].filter((r, i, all) => {
    const next = all[i + 1];
    return (
      (!r || instant(r.posted_at) <= until) &&
      (since === null || !next || instant(next.posted_at) >= since)
    );
  });
  const candidates = possible.filter(fits);
  if (!candidates.length) throw new DraftError('unsupported_history', 'estimate_rate_not_found');
  return candidates.some(touches) ? candidates : undefined;
}

function refuseUnlessUndone(a: Accrual, basis: DraftBasis, valueOf?: (row: Row) => StockDecimal) {
  const reason = undoneIssueRefusal(
    a,
    basis.entries.find((e) => e.id === a.realized_entry_id),
    basis.ledger.filter((r) => r.entry_id === a.realized_entry_id),
    valueOf,
  );
  if (reason) throw new DraftError('unsupported_history', reason);
}

function replayItem(
  basis: DraftBasis,
  closure: ReturnType<typeof validateStockCostSourceClosure>,
  scope: DraftScope,
  changes: DraftChange[],
  dates: Set<string>,
) {
  const item = basis.items.find((i) => i.id === scope.itemId);
  supported(
    item?.is_stock_item && item.archived_at === null && item.valuation_method === 'moving_avg',
  );
  const rows = basis.ledger.filter((r) => r.item_id === item.id).sort(orderStockSourceRows);
  const rowsByEntry = groupBy(rows, (r) => r.entry_id);
  const rowsByWarehouse = groupBy(rows, (r) => r.warehouse_id);
  const countsByEntry = groupBy(
    basis.counts.filter((c) => c.item_id === item.id),
    (c) => c.adjustment_entry_id ?? '',
  );
  const start = rows.findIndex((r) => r.entry_id === scope.receiptId);
  supported(
    start >= 0 &&
      rows.filter((r) => r.entry_id === scope.receiptId && d(r.qty_delta).sign > 0).length === 1,
  );
  const receiptAt = instant(rows[start].posted_at);
  const revised = new Map<string, ReplayValue>();
  const states = new Map<string, State>();
  const raw = new Map<string, State>();
  const { docs, parents } = closure;
  const meta = new Map<string, ReplayMeta>();
  const qualifiedCountIds = new Set<string>();
  const transfer = new Map<string, { old: StockDecimal; next: StockDecimal; oldRate: number }>();
  const touched = new Set(rows.slice(start).map((r) => r.entry_id));
  supported(
    !basis.corrections.some(
      (c) => (c.source && touched.has(c.source)) || (c.replacement && touched.has(c.replacement)),
    ),
  );
  const anchor = docs.get(scope.receiptId);
  supported(anchor?.type === 'receipt' && anchor.status === 'submitted' && anchor.posted_at);
  let cutoff = receiptAt;
  for (const time of [anchor.physical_at, anchor.posted_at]) {
    if (time && instant(time) < cutoff) cutoff = instant(time);
  }
  const startId = BigInt(rows[start].id);
  const scopedSkips = basis.skips.filter((s) => s.item_id === item.id);
  for (const parent of parents.values()) {
    if (!parent.legs.some((leg) => leg.line.item_id === item.id)) continue;
    if (touched.has(parent.entry.id)) {
      // A touched sibling's skip is just as material as a skip of this item.
      supported(!parent.skips.length);
    } else {
      // No parent is pre-anchor because its ledger is missing. Full closure
      // is already proved and independent lifecycle/checkpoint clocks must
      // also bound the entire frozen parent strictly before the anchor.
      supported(
        parent.latestEvidenceAt < cutoff && parent.rows.every((r) => BigInt(r.id) < startId),
      );
    }
  }
  for (const id of touched) {
    const entry = docs.get(id);
    supported(entry?.posted_at && ['submitted', 'cancelled'].includes(entry.status));
    const related = rowsByEntry.get(id)!;
    // A reviewed range cannot cut through an entry or a cancellation batch.
    supported(related.every((r) => BigInt(r.id) >= BigInt(rows[start].id)));
    const first = instant(related[0].posted_at);
    const orig = related.filter((r) => instant(r.posted_at) === first);
    const other = related.slice(orig.length);
    supported(
      entry.status === 'submitted'
        ? other.length === 0
        : other.length > 0 &&
            other.every((r) => instant(r.posted_at) === instant(other[0].posted_at)),
    );
    meta.set(id, {
      original: orig,
      reverse: new Set(other.map((r) => r.id)),
      legs: parents.get(id)!.legs.filter((leg) => leg.line.item_id === item.id),
      seen: 0,
      nextMate: 0,
    });
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i],
      wh = r.warehouse_id;
    const old = raw.get(wh) ?? initial();
    const current = states.get(wh) ?? initial();
    const qd = d(r.qty_delta),
      qa = d(r.qty_after),
      v = d(r.value_delta),
      rate = d(r.valuation_rate);
    supported(i === 0 || instant(rows[i - 1].posted_at) <= instant(r.posted_at));
    supported(qtyEqual(old.qty.plus(qd), qa) && qa.sign >= 0 && rate.sign >= 0);
    const rawSum = old.postedSum.plus(v);
    if (i < start) {
      const frozen = { qty: qa, rate, postedSum: rawSum, revisedSum: rawSum };
      raw.set(wh, frozen);
      states.set(wh, frozen);
      revised.set(r.id, { value: v, rate });
      continue;
    }
    supported(old.postedSum.minus(old.qty.times(old.rate)).abs().compare(residualFloor) <= 0);
    const entry = docs.get(r.entry_id)!;
    const m = meta.get(r.entry_id)!;
    dates.add(r.posted_at);
    if (entry.posted_at) dates.add(entry.posted_at);
    if (entry.physical_at) dates.add(entry.physical_at);
    const allCounts = countsByEntry.get(entry.id) ?? [];
    for (const c of allCounts) dates.add(c.counted_at);
    const reverse = m.reverse.has(r.id);
    let oldExpected: StockDecimal,
      legacyIncomingRate: number | null = null;
    let effective: StockDecimal;
    if (reverse) {
      const mate = m.original[m.nextMate++];
      const prior = mate && revised.get(mate.id);
      supported(prior && mate.warehouse_id === wh && qtyEqual(d(mate.qty_delta).neg(), qd));
      oldExpected = d(mate.value_delta).neg();
      effective = prior.value.neg();
    } else {
      const leg = m.legs[m.seen++];
      supported(leg && leg.wh === wh && qtyEqual(leg.qty, qd));
      const line = leg.line;
      if (allCounts.length) {
        const c = allCounts.find((x) => x.warehouse_id === wh);
        supported(
          allCounts.length === 1 &&
            c &&
            !scopedSkips.some((s) => s.warehouse_id === wh) &&
            !basis.counts.some(
              (other) =>
                other.id !== c.id &&
                other.item_id === item.id &&
                other.warehouse_id === wh &&
                other.status === 'locked' &&
                !qualifiedCountIds.has(other.id) &&
                instant(other.counted_at) <= instant(c.counted_at),
            ),
        );
        checkCount(c, entry, r, old.qty, rowsByWarehouse.get(wh)!, docs);
        qualifiedCountIds.add(c.id);
      }
      if (entry.type === 'transfer') {
        if (qd.sign < 0) {
          supported(!transfer.has(line.id));
          oldExpected = old.rate.times(qd);
          effective = current.rate.times(qd);
          transfer.set(line.id, { old: oldExpected, next: effective, oldRate: asLegacy(old.rate) });
        } else {
          const mate = transfer.get(line.id);
          supported(mate);
          transfer.delete(line.id);
          legacyIncomingRate = mate.oldRate;
          oldExpected = mate.old.neg();
          effective = mate.next.neg();
        }
      } else if (qd.sign < 0) {
        oldExpected = old.rate.times(qd);
        effective = current.rate.times(qd);
      } else {
        supported(line.rate !== null);
        const oldRate = d(line.rate);
        legacyIncomingRate = asLegacy(oldRate);
        let nextRate = oldRate;
        if (r.id === rows[start].id) {
          supported(
            line.id === scope.receiptLineId && entry.type === 'receipt' && m.legs.length === 1,
          );
          nextRate = d(scope.approvedRate);
        } else if (entry.type === 'adjustment') {
          // Do not assume that an unlinked positive legacy adjustment is a
          // fixed purchase basis or a carrying-rate count. The source schema
          // does not distinguish those two historical interpretations.
          supported(allCounts.length && qtyEqual(oldRate, old.rate));
          nextRate = current.rate;
        }
        supported(nextRate.sign >= 0);
        oldExpected = oldRate.times(qd);
        effective = nextRate.times(qd);
        move(changes, 'line', line.id, [line.rate], [nextRate.toString()]);
      }
    }
    const legacyBin = { qty: asLegacy(old.qty), rate: asLegacy(old.rate) };
    const legacyValue = reverse
      ? undefined
      : computeLegValue(legacyBin, asLegacy(qd), legacyIncomingRate).valueDelta;
    supported(oldMoneyMatches(v, oldExpected, legacyValue));
    const oldStep = exactStockStep(old.qty, old.rate, qd, v);
    const nextStep = exactStockStep(current.qty, current.rate, qd, effective);
    const legacyStep = applyLedgerDelta(legacyBin, asLegacy(qd), asLegacy(v));
    supported(oldMoneyMatches(rate, oldStep.rate, legacyStep.rate) && qtyEqual(nextStep.qty, qa));
    const oldHasResidual = oldStep.residual.abs().compare(residualFloor) > 0;
    const nextHasResidual = nextStep.residual.abs().compare(residualFloor) > 0;
    supported(oldHasResidual === nextHasResidual);
    let oldCarry = rawSum;
    let newCarry = current.revisedSum.plus(effective);
    revised.set(r.id, { value: effective, rate: nextStep.rate });
    move(
      changes,
      'ledger',
      r.id,
      [r.value_delta, r.valuation_rate],
      [effective.toString(), nextStep.rate.toString()],
    );
    if (oldHasResidual) {
      const mate = rows[++i];
      supported(
        mate?.entry_id === r.entry_id &&
          mate.warehouse_id === wh &&
          instant(mate.posted_at) === instant(r.posted_at) &&
          d(mate.qty_delta).sign === 0 &&
          qtyEqual(d(mate.qty_after), qa) &&
          oldMoneyMatches(d(mate.valuation_rate), rate) &&
          oldMoneyMatches(d(mate.value_delta), oldStep.residual.neg(), -legacyStep.residual),
      );
      const residual = nextStep.residual.neg();
      oldCarry = oldCarry.plus(d(mate.value_delta));
      newCarry = newCarry.plus(residual);
      revised.set(mate.id, { value: residual, rate: nextStep.rate });
      move(
        changes,
        'ledger',
        mate.id,
        [mate.value_delta, mate.valuation_rate],
        [residual.toString(), nextStep.rate.toString()],
      );
    }
    supported(
      oldCarry.minus(qa.times(rate)).abs().compare(residualFloor) <= 0 &&
        newCarry.minus(qa.times(nextStep.rate)).abs().compare(residualFloor) <= 0,
    );
    raw.set(wh, { qty: qa, rate, postedSum: oldCarry, revisedSum: oldCarry });
    states.set(wh, { qty: qa, rate: nextStep.rate, postedSum: oldCarry, revisedSum: newCarry });
  }
  supported(
    !transfer.size &&
      [...meta.values()].every(
        (m) => m.seen === m.legs.length && (!m.reverse.size || m.nextMate === m.original.length),
      ),
  );

  const bins = basis.bins.filter((b) => b.item_id === item.id);
  supported(bins.length === states.size);
  for (const b of bins) {
    const old = raw.get(b.warehouse_id),
      next = states.get(b.warehouse_id);
    supported(
      old && next && qtyEqual(old.qty, d(b.qty)) && qtyEqual(old.rate, d(b.valuation_rate)),
    );
    move(
      changes,
      'bin',
      item.id + ':' + b.warehouse_id,
      [b.valuation_rate],
      [next.rate.toString()],
    );
  }
  for (const a of basis.accruals.filter((x) => x.item_id === item.id)) {
    supported(['open', 'realized', 'released'].includes(a.status));
    supported(d(a.qty).sign > 0);
    if (a.status === 'realized') {
      const issue = a.realized_entry_id ? docs.get(a.realized_entry_id) : undefined;
      supported(
        issue?.type === 'issue' &&
          ['submitted', 'cancelled'].includes(issue.status) &&
          issue.source_kind === a.source &&
          issue.source_id === a.source_id,
      );
      const reason = realizedRefusal(a, rowsByEntry.get(issue.id) ?? []);
      if (reason) throw new DraftError('unsupported_history', reason);
    } else if (wasRealized(a)) {
      supported(a.status === 'released');
      refuseUnlessUndone(a, basis, (r) => revised.get(r.id)!.value);
    }
    const history = rowsByWarehouse.get(a.warehouse_id) ?? [];
    const basisRows = estimateBasis(a, history, receiptAt, startId);
    if (!basisRows) continue; // the estimate was taken before the corrected receipt
    dates.add(a.created_at);
    if (a.realized_at) dates.add(a.realized_at);
    supported(
      oldMoneyMatches(
        d(a.est_value),
        d(a.qty).times(d(a.est_unit_cost)).rounded(4),
        round4(asLegacy(d(a.qty)) * asLegacy(d(a.est_unit_cost))),
      ),
    );
    const corrected = basisRows.map((r) => (r ? revised.get(r.id)!.rate : z));
    const next = corrected[0]!;
    if (corrected.some((rate) => !qtyEqual(rate, next)))
      throw new DraftError('unsupported_history', 'estimate_rate_ambiguous');
    move(
      changes,
      'accrual',
      a.id,
      [a.est_unit_cost, a.est_value, a.realized_value],
      [next.toString(), d(a.qty).times(next).rounded(4).toString(), a.realized_value],
    );
  }
}

/** Compute all required changes, even where the caller leaves out an event. */
export function deriveStockCostReplay(scope: readonly DraftScope[], basis: DraftBasis) {
  supported(basis.version === stockCostSourceVersion);
  const changes: DraftChange[] = [],
    dates = new Set<string>();
  try {
    // First, so an incomplete undo is refused with its own reason.
    for (const a of basis.accruals) {
      const saved = realizedFields(a).filter((v) => v !== null).length;
      if (saved > 0 && saved < 4)
        throw new DraftError('unsupported_history', 'realized_fields_incomplete');
    }
    for (const a of basis.accruals)
      if (a.status === 'released' && wasRealized(a)) refuseUnlessUndone(a, basis);
    const closure = validateStockCostSourceClosure(basis);
    for (const item of scope) replayItem(basis, closure, item, changes, dates);
  } catch (e) {
    if (e instanceof DraftError) throw e;
    throw new DraftError('unsupported_history');
  }
  supported(changes.length > 0 && changes.length <= 2_000);
  return { changes, dates: [...dates] };
}

export function verifyCompleteStockCostReplay(cmd: DraftCommand, basis: DraftBasis) {
  const result = deriveStockCostReplay(cmd.scope, basis);
  const key = (c: DraftChange) => c.kind + ':' + c.key;
  const reviewed = new Map(cmd.changes.map((c) => [key(c), c]));
  if (
    result.changes.length !== reviewed.size ||
    result.changes.some((c) => {
      const other = reviewed.get(key(c));
      return (
        !other ||
        c.before.some((v, i) => v !== other.before[i]) ||
        c.after.some((v, i) =>
          v === null
            ? other.after[i] !== null
            : other.after[i] === null || !qtyEqual(d(v), d(other.after[i]!)),
        )
      );
    })
  )
    throw new DraftError('cost_conflict');
  return result;
}

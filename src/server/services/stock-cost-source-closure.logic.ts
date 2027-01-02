import { type DraftBasis, DraftError } from './stock-cost-restatement-draft.logic';
import {
  asLegacy,
  legacyDecimal,
  type StockDecimal,
  stockDecimal as d,
} from './stock-exact-decimal';
import { EPS } from './stock.logic';

type Entry = DraftBasis['entries'][number];
type Item = DraftBasis['items'][number];
type Line = DraftBasis['lines'][number];
type Row = DraftBasis['ledger'][number];
type Skip = DraftBasis['skips'][number];
type Batch = { at: bigint; rows: Row[] };
type Leg = { line: Line; wh: string; qty: StockDecimal };

export function supported(test: unknown): asserts test {
  if (!test) throw new DraftError('unsupported_history');
}

// Posting accepts a balance down to -EPS (wouldGoNegative) and counts up to EPS as empty.
const emptyQty = legacyDecimal(EPS)!;
export const notNegativeQty = (qty: StockDecimal) => qty.plus(emptyQty).sign >= 0;
export const isEmptyQty = (qty: StockDecimal) => qty.abs().compare(emptyQty) <= 0;

/** `after` is the exact sum, or precisely what the float writer stored for it: 0.3 - 0.1 is kept
 *  as 0.19999999999999998. */
export const quantityCarries = (before: StockDecimal, delta: StockDecimal, after: StockDecimal) =>
  before.plus(delta).compare(after) === 0 ||
  legacyDecimal(asLegacy(before) + asLegacy(delta))?.compare(after) === 0;

// Date alone truncates the microseconds that disambiguate adjacent PG events.
export function stockCostInstant(value: string) {
  const ms = Date.parse(value);
  supported(Number.isSafeInteger(ms));
  const fraction = (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0').slice(3, 6);
  return BigInt(ms) * 1000n + BigInt(fraction);
}

export function groupStockSourceBy<T>(rows: readonly T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function orderStockSourceRows(a: Row, b: Row) {
  const left = BigInt(a.id),
    right = BigInt(b.id);
  return left < right ? -1 : left > right ? 1 : 0;
}

function expectedLegs(
  entry: Entry,
  lines: Line[],
  items: ReadonlyMap<string, Item>,
  warehouses: Set<string>,
) {
  supported(lines.length && new Set(lines.map((l) => l.line_no)).size === lines.length);
  const legs: Leg[] = [];
  for (const line of [...lines].sort((a, b) => a.line_no - b.line_no)) {
    const item = items.get(line.item_id);
    // The posted schema holds stock UOM quantities. A historical foreign UOM
    // is not a conversion instruction, including on an unreviewed sibling.
    supported(item && (line.uom === null || line.uom === item.uom));
    const qty = d(line.qty);
    supported(qty.sign > 0 && Number.isSafeInteger(line.line_no) && line.line_no >= 0);
    if (line.rate !== null) supported(d(line.rate).sign >= 0);
    const { from_warehouse_id: from, to_warehouse_id: to } = line;
    if (entry.type === 'transfer') supported(from && to && from !== to);
    else if (entry.type === 'issue') supported(from && !to);
    else if (entry.type === 'receipt') supported(!from && to && line.rate !== null);
    else if (entry.type === 'adjustment') supported(Boolean(from) !== Boolean(to));
    else supported(false);
    if (from) {
      supported(warehouses.has(from));
      legs.push({ line, wh: from, qty: qty.neg() });
    }
    if (to) {
      supported(warehouses.has(to));
      legs.push({ line, wh: to, qty });
    }
  }
  return legs;
}

function batchesFor(rows: Row[]) {
  const batches: Batch[] = [];
  for (const row of [...rows].sort(orderStockSourceRows)) {
    const at = stockCostInstant(row.posted_at);
    const last = batches.at(-1);
    if (last?.at === at) last.rows.push(row);
    else {
      supported(!last || last.at < at);
      batches.push({ at, rows: [row] });
      supported(batches.length <= 2);
    }
  }
  return batches;
}

// A value-only companion can never stand in for a physical movement. Match
// physical rows separately, but require any companions to be in the same
// movement batch/bin at the same quantity. Replay still checks scoped money.
function physicalRows(batch: Batch | undefined) {
  const physical: Row[] = [];
  let previous: Row | undefined;
  const endingQty = new Map<string, StockDecimal>();
  for (const row of batch?.rows ?? []) {
    const key = row.item_id + ':' + row.warehouse_id;
    const after = d(row.qty_after);
    const delta = d(row.qty_delta);
    const before = after.minus(delta);
    const value = d(row.value_delta);
    const earlier = endingQty.get(key);
    supported(
      notNegativeQty(after) &&
        notNegativeQty(before) &&
        d(row.valuation_rate).sign >= 0 &&
        (!earlier || quantityCarries(earlier, delta, after)),
    );
    if (delta.sign !== 0) physical.push(row);
    else {
      supported(
        previous &&
          previous.item_id === row.item_id &&
          previous.warehouse_id === row.warehouse_id &&
          value.sign !== 0,
      );
    }
    endingQty.set(key, after);
    previous = row;
  }
  return physical;
}

function matchPhase(
  entry: Entry,
  expected: Leg[],
  batch: Batch | undefined,
  skips: Skip[],
  phase: Skip['phase'],
) {
  const absorbed = new Set<number>();
  const matchKey = (item: string, wh: string, qty: StockDecimal, line: string | null) =>
    JSON.stringify([item, wh, qty.toString(), line]);
  const candidates = new Map<string, number[]>();
  if (skips.length) {
    for (const [index, leg] of expected.entries()) {
      const key = matchKey(
        leg.line.item_id,
        leg.wh,
        leg.qty,
        phase === 'submit' ? leg.line.id : null,
      );
      const previous = candidates.get(key);
      if (previous) previous.push(index);
      else candidates.set(key, [index]);
    }
  }
  for (const skip of skips) {
    supported(
      skip.id &&
        skip.count_line_id &&
        skip.checkpoint_counted_at &&
        skip.checkpoint_locked_at &&
        entry.physical_at &&
        stockCostInstant(skip.physical_at) === stockCostInstant(entry.physical_at) &&
        stockCostInstant(skip.physical_at) <= stockCostInstant(skip.checkpoint_counted_at) &&
        stockCostInstant(skip.checkpoint_counted_at) <=
          stockCostInstant(skip.checkpoint_locked_at) &&
        stockCostInstant(skip.checkpoint_locked_at) <= stockCostInstant(skip.created_at) &&
        (phase === 'submit' ? skip.entry_line_id !== null : skip.entry_line_id === null),
    );
    // Submit skips identify their line. Cancellation skips have no line ID,
    // so ambiguous matches are not provable even when the total is right.
    const matching = candidates.get(
      matchKey(skip.item_id, skip.warehouse_id, d(skip.qty_delta), skip.entry_line_id),
    );
    supported(matching?.length === 1 && !absorbed.has(matching[0]));
    absorbed.add(matching[0]);
  }
  const posted = expected.filter((_, index) => !absorbed.has(index));
  const physical = physicalRows(batch);
  supported(posted.length === physical.length);
  for (const [i, leg] of posted.entries()) {
    const row = physical[i];
    supported(
      row.item_id === leg.line.item_id &&
        row.warehouse_id === leg.wh &&
        leg.qty.compare(d(row.qty_delta)) === 0,
    );
  }
  return posted;
}

function sameOrEarlierClock(a: bigint, b: bigint) {
  // Header lifecycle writers use JS Date (millisecond precision), unlike the
  // database movement clock. Comparisons against a cutoff remain microsecond exact.
  return a / 1000n <= b / 1000n;
}

export function validateStockCostSourceClosure(basis: DraftBasis) {
  supported(
    basis.entries.length <= 50_000 &&
      basis.ledger.length <= 50_000 &&
      basis.lines.length <= 50_000 &&
      basis.skips.length <= 50_000,
  );
  const byEntry = <T extends { entry_id: string }>(rows: readonly T[]) =>
    groupStockSourceBy(rows, (r) => r.entry_id);
  const linesByEntry = byEntry(basis.lines);
  const rowsByEntry = byEntry(basis.ledger);
  const skipsByEntry = byEntry(basis.skips);
  const docs = new Map(basis.entries.map((entry) => [entry.id, entry]));
  const items = new Map([...basis.items, ...basis.sibling_items].map((item) => [item.id, item]));
  const warehouses = new Set(basis.warehouses.map((warehouse) => warehouse.id));
  for (const roster of [linesByEntry, rowsByEntry, skipsByEntry]) {
    for (const id of roster.keys()) supported(docs.has(id));
  }

  const parents = new Map<
    string,
    {
      entry: Entry;
      legs: Leg[];
      rows: Row[];
      skips: Skip[];
      latestEvidenceAt: bigint;
    }
  >();
  for (const entry of basis.entries) {
    supported(entry.posted_at && ['submitted', 'cancelled'].includes(entry.status));
    const postedAt = stockCostInstant(entry.posted_at);
    const updatedAt = stockCostInstant(entry.updated_at);
    const createdAt = stockCostInstant(entry.created_at);
    const physicalAt = entry.physical_at ? stockCostInstant(entry.physical_at) : postedAt;
    supported(sameOrEarlierClock(createdAt, updatedAt) && sameOrEarlierClock(postedAt, updatedAt));
    const legs = expectedLegs(entry, linesByEntry.get(entry.id) ?? [], items, warehouses);
    const rows = rowsByEntry.get(entry.id) ?? [];
    const skips = skipsByEntry.get(entry.id) ?? [];
    supported(skips.every((s) => s.phase === 'submit' || s.phase === 'cancel'));
    const submitSkips = skips.filter((s) => s.phase === 'submit');
    const cancelSkips = skips.filter((s) => s.phase === 'cancel');
    const [original, reverse] = batchesFor(rows);
    supported(!original || sameOrEarlierClock(original.at, postedAt));
    supported(
      !reverse ||
        (sameOrEarlierClock(postedAt, reverse.at) && sameOrEarlierClock(reverse.at, updatedAt)),
    );
    const originallyPosted = matchPhase(entry, legs, original, submitSkips, 'submit');
    if (entry.status === 'submitted') supported(!reverse && !cancelSkips.length);
    else {
      // Only original physical ledger legs can be reversed. When all original
      // legs were checkpoint-skipped, cancellation of that parent requires no
      // inverse. This is evidence of no effect, not inference from a missing row.
      matchPhase(
        entry,
        originallyPosted.map((leg) => ({ ...leg, qty: leg.qty.neg() })),
        reverse,
        cancelSkips,
        'cancel',
      );
    }
    // Every clock relevant to a frozen pre-anchor exclusion must corroborate
    // it, including the clocks of siblings and a later status-only cancellation.
    let latestEvidenceAt = [
      postedAt,
      updatedAt,
      createdAt,
      physicalAt,
      original?.at,
      reverse?.at,
    ].reduce<bigint>((latest, at) => (at !== undefined && at > latest ? at : latest), postedAt);
    for (const skip of skips) {
      for (const time of [
        skip.physical_at,
        skip.created_at,
        skip.checkpoint_counted_at!,
        skip.checkpoint_locked_at!,
      ]) {
        const at = stockCostInstant(time);
        if (at > latestEvidenceAt) latestEvidenceAt = at;
      }
    }
    parents.set(entry.id, { entry, legs, rows, skips, latestEvidenceAt });
  }
  return { docs, parents };
}

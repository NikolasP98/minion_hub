/**
 * Meta spec 207: per-org change history keeps X days, by plan.
 *
 * Owner, 17 Dec 2026: Opera and Escala keep 30 days, every other plan 7. The stored plans
 * (`org_plans.plan_key`, entitlements catalog) are only `base` and `premium`, and the spec
 * maps Opera and Escala to `premium`. An org with no plan row, or any other key, gets 7.
 * The window comes from the stored row, never from resolveEntitlements (which answers `base`
 * for everyone while ENTITLEMENTS_ENFORCED is off).
 *
 * The plan window is what the change-history screen and undo may show. It is NOT how long a
 * row is stored: these rows are the log of who changed which personal data and when, and the
 * Peruvian data-protection Reglamento (DS 016-2024-JUS art. 46.3) requires such logs to be kept
 * at least two years. So the prune deletes only trigger rows (`source = 'row'`,
 * 20261217160000_org_change_history.sql) older than AUDIT_LOG_MIN_RETENTION, for every plan.
 * App rows (and any future view or export rows) are never deleted here. Dry run by default
 * (counts and sizes only), batched, idempotent.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { PlanKey } from '$server/entitlements/catalog';

// TODO(handoff): no Opera/Escala plan is stored yet (org_plans keys are base|premium), so
// premium stands for both; switch to the priced plan keys when they exist. The read-time
// window (screen + undo) is not built yet. Meta proposals/2026-12-17-org-change-history-open-ends.md.
export const CHANGE_HISTORY_DAYS = { base: 7, premium: 30 } as const satisfies Record<
  PlanKey,
  number
>;

/** Reglamento de la Ley 29733 (DS 016-2024-JUS) art. 46.3: interaction logs kept >= 2 years. */
export const AUDIT_LOG_MIN_RETENTION = '2 years';

export interface ChangeHistoryDb {
  execute(query: SQL): PromiseLike<unknown>;
}
export interface ChangeHistoryRetentionResult {
  applied: boolean;
  rows: number;
  bytes: number;
}

const EXPIRED = sql`select a.id, pg_column_size(a.*) as bytes
  from doc_audit_log a
  where a.source = 'row'
    and a.occurred_at < now() - ${AUDIT_LOG_MIN_RETENTION}::interval`;

type Row = { id: string; bytes: number | string | null };
const rowsOf = (result: unknown) => [...(result as Iterable<Row>)];
const total = (rows: Row[]) => rows.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0);

export async function pruneChangeHistory(
  db: ChangeHistoryDb,
  options: { apply?: boolean; batchSize?: number; maxBatches?: number } = {},
): Promise<ChangeHistoryRetentionResult> {
  const { apply = false, batchSize = 500, maxBatches = Number.POSITIVE_INFINITY } = options;
  if (!apply) {
    const [counted] = [
      ...((await db.execute(
        sql`select count(*)::int as rows, coalesce(sum(bytes), 0)::bigint as bytes from (${EXPIRED}) e`,
      )) as Iterable<{ rows: number; bytes: number | string }>),
    ];
    return { applied: false, rows: Number(counted?.rows ?? 0), bytes: Number(counted?.bytes ?? 0) };
  }
  let rows = 0,
    bytes = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const deleted = rowsOf(
      await db.execute(sql`with picked as (${EXPIRED} order by a.occurred_at limit ${batchSize}
          for update of a skip locked)
        delete from doc_audit_log d using picked where d.id = picked.id
        returning d.id, picked.bytes`),
    );
    rows += deleted.length;
    bytes += total(deleted);
    if (deleted.length < batchSize) break;
  }
  return { applied: true, rows, bytes };
}

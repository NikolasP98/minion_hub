import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { insertNotifications, resolveByKeys } from '$server/services/inbox/inbox.service';
import { INBOX_RULES } from '$server/services/inbox/rules';
import { crmBirthdayRule } from '$server/services/inbox/rules/crm-birthday';
import type { CoreCtx } from '$server/auth/core-ctx';

/** Run normal rules for orgs with scheduling or POS data. Also revisit orgs
 * with legacy birthday notices after their scheduling/POS data is gone. */
async function listEvaluableOrgs() {
  const db = getCoreDb();
  return (await db.execute(sql`
    select org_id, bool_or(run_all) as run_all
    from (
      select org_id, true as run_all from sched_resources
      union
      select org_id, true as run_all from pos_shifts
      union
      select org_id, false as run_all from app_notifications
      where kind = 'crm.birthday' and org_id is not null
        and (scope = 'org' or data->>'count' is null)
    ) orgs
    group by org_id
  `)) as unknown as Array<{ org_id: string; run_all: boolean }>;
}

export interface EvaluateOrgResult {
  orgId: string;
  ok: boolean;
  /** Rows newly inserted this tick; drafts whose dedupe key already exists are not counted. */
  upserted: number;
  resolved: number;
  error?: string;
}

/** Run every registered rule for one org. Never throws — a rule's own failure
 *  (or the whole org's) is caught and reported, never allowed to abort the
 *  tick for the next org (DoD: per-org isolation). */
async function evaluateOrg(ctx: CoreCtx, now: Date, runAll: boolean): Promise<EvaluateOrgResult> {
  let upserted = 0;
  let resolved = 0;
  try {
    for (const rule of runAll ? INBOX_RULES : [crmBirthdayRule]) {
      try {
        const { upserts, resolve } = runAll
          ? await rule.evaluate(ctx, now)
          : await crmBirthdayRule.evaluate(ctx, now, true);
        // One transaction per rule; rows whose key already exists are skipped.
        if (upserts.length > 0) upserted += await insertNotifications(ctx, upserts);
        if (resolve.length > 0) {
          resolved += await resolveByKeys(ctx, resolve);
        }
      } catch (err) {
        console.error('[inbox-evaluate] rule failed', ctx.tenantId, rule.key, err);
      }
    }
    return { orgId: ctx.tenantId, ok: true, upserted, resolved };
  } catch (err) {
    console.error('[inbox-evaluate] org failed', ctx.tenantId, err);
    return {
      orgId: ctx.tenantId,
      ok: false,
      upserted,
      resolved,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Entry point wired into GET /api/jobs/tick. */
export async function evaluateInboxRules(now = new Date()): Promise<EvaluateOrgResult[]> {
  const db = getCoreDb();
  const orgs = await listEvaluableOrgs();
  const results: EvaluateOrgResult[] = [];
  for (const { org_id: orgId, run_all: runAll } of orgs) {
    results.push(await evaluateOrg({ db, tenantId: orgId }, now, runAll));
  }
  return results;
}

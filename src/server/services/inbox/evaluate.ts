import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { insertNotifications, resolveByKeys } from '$server/services/inbox/inbox.service';
import { INBOX_RULES } from '$server/services/inbox/rules';
import type { CoreCtx } from '$server/auth/core-ctx';

/** Orgs with any scheduling or POS data — the practical stand-in for "POS or
 *  scheduling enabled" (module toggles default to enabled; the rules have
 *  nothing to evaluate for an org with no rows in either table anyway). */
async function listEvaluableOrgIds(): Promise<string[]> {
  const db = getCoreDb();
  const rows = (await db.execute(
    sql`select org_id from sched_resources union select org_id from pos_shifts`,
  )) as unknown as Array<{ org_id: string }>;
  return [...new Set(rows.map((r) => r.org_id))];
}

export interface EvaluateOrgResult {
  orgId: string;
  ok: boolean;
  /** Rows newly inserted this tick; drafts whose dedupe key already exists are not counted. */
  upserted: number;
  resolved: number;
  /** Rules that threw. The others still ran, so this alone is not a failed evaluation. */
  failedRules?: string[];
  /** Nothing could be evaluated for this org. */
  error?: string;
}

/** Run every registered rule for one org. Never throws — a rule's own failure
 *  (or the whole org's) is caught and reported, never allowed to abort the
 *  tick for the next org (DoD: per-org isolation). */
async function evaluateOrg(ctx: CoreCtx, now: Date): Promise<EvaluateOrgResult> {
  let upserted = 0;
  let resolved = 0;
  const failed: string[] = [];
  try {
    for (const rule of INBOX_RULES) {
      try {
        const { upserts, resolve } = await rule.evaluate(ctx, now);
        // One transaction per rule; rows whose key already exists are skipped.
        if (upserts.length > 0) upserted += await insertNotifications(ctx, upserts);
        if (resolve.length > 0) {
          resolved += await resolveByKeys(ctx, resolve);
        }
      } catch (err) {
        console.error('[inbox-evaluate] rule failed', ctx.tenantId, rule.key, err);
        failed.push(rule.key);
      }
    }
    return {
      orgId: ctx.tenantId,
      ok: failed.length === 0,
      upserted,
      resolved,
      ...(failed.length ? { failedRules: failed } : {}),
      ...(failed.length === INBOX_RULES.length ? { error: 'all_rules_failed' } : {}),
    };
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
  const orgIds = await listEvaluableOrgIds();
  const results: EvaluateOrgResult[] = [];
  for (const orgId of orgIds) {
    results.push(await evaluateOrg({ db, tenantId: orgId }, now));
  }
  return results;
}

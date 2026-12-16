import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { memoRequest } from '$server/db/request-memo';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';

/**
 * Hub load speed F3 (meta spec 205): org-scoped reads kept in this function instance's memory,
 * valid for one data version of the domains they read.
 *
 * Why not Valkey: the Hub runs in cle1 (us-east-2, beside the database) and production Valkey is
 * the netcup host in Manassas, VA, about 14 ms away per round trip. Checking the version is one
 * in-region statement per request instead, and stays exact across instances: every write to a
 * domain's tables bumps `hub_data_versions` at commit (trigger, migration 20261217120000), so a
 * read never serves data older than the version it was stored under.
 *
 * Domain → tables (keep in step with that migration's trigger list):
 * - shell: app_modules, org_apps, app_nav_config, app_table_config
 * - catalog: fin_products, fin_product_components, stk_consumption, stk_items, pos_settings
 * - scheduling: sched_resources, sched_schedules, sched_availability, sched_event_types,
 *   sched_event_type_resources, sched_event_kinds
 * A cached loader may read ONLY tables of the domains it names.
 */
// TODO(handoff): rbac-caps and entitlements still read through Valkey (about 14 ms per hit from
// cle1); move them here or move Valkey to us-east-2. See meta:
// proposals/2026-12-16-hub-load-speed-b-open-ends.md.
export type DataDomain = 'shell' | 'catalog' | 'scheduling';

const MAX_ENTRIES = 500;
/** Bounds staleness if the bump triggers were ever removed while this code runs (rollback). */
const MAX_AGE_MS = 10 * 60_000;
const entries = new Map<string, { at: number; value: unknown }>();

let tableExists: boolean | undefined;

async function readVersions(orgId: string): Promise<Map<string, number>> {
  // The request's org transaction holds the only RLS connection: read on it, never beside it.
  const ambient = currentAmbientOrgTx();
  const db =
    ambient && ambient.tenantId === orgId && !ambient.poisoned && !ambient.closed
      ? ambient.tx
      : getCoreDb();
  // A missing table must not abort a shared transaction (deploy before migrate, or rollback).
  if (tableExists === undefined) {
    const [row] = (await db.execute(
      sql`select to_regclass('public.hub_data_versions') is not null as ok`,
    )) as unknown as Array<{ ok: boolean }>;
    tableExists = row?.ok === true;
  }
  if (!tableExists) throw new Error('hub_data_versions is not installed');
  const rows = (await db.execute(
    sql`select domain, version from hub_data_versions where org_id = ${orgId}`,
  )) as unknown as Array<{ domain: string; version: string | number }>;
  return new Map(rows.map((r) => [r.domain, Number(r.version)]));
}

/** The org's versions, read once per GET request (memoRequest) and fresh on every write request. */
export function orgDataVersions(orgId: string): Promise<Map<string, number>> {
  return memoRequest(`org-data-versions:${orgId}`, () => readVersions(orgId));
}

/**
 * `load()` once per (org, key, versions of `domains`) on this instance. Callers get a copy, so
 * mutating a result never changes the stored one. Any version-read error falls back to `load()`.
 */
export async function versionedRead<T>(
  orgId: string,
  domains: readonly DataDomain[],
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  let versions: Map<string, number>;
  try {
    versions = await orgDataVersions(orgId);
  } catch {
    return load();
  }
  const id = `${orgId}|${key}|${domains.map((d) => `${d}:${versions.get(d) ?? 0}`).join(',')}`;
  const hit = entries.get(id);
  if (hit && Date.now() - hit.at < MAX_AGE_MS) {
    entries.delete(id); // re-insert: Map order is the LRU order
    entries.set(id, hit);
    return structuredClone(hit.value) as T;
  }
  const value = await load();
  entries.set(id, { at: Date.now(), value: structuredClone(value) });
  if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  return value;
}

/** Test-only: forget every stored read. */
export function clearVersionedReads(): void {
  entries.clear();
  tableExists = undefined;
}

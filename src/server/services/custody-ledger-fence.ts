import { sql } from 'drizzle-orm';
import type { LedgerTx } from '$server/db/pg-ledger-client';
import type { IngestRow, RoutingPatch } from '$server/services/messages.service';

const CUSTODY_PLUGINS = new Set(['whatsapp', 'telegram']);

/** Runs inside the ledger transaction, before its role switch; returns what may be written. */
export type LedgerAdmit<T> = (tx: Pick<LedgerTx, 'execute'>, items: T[]) => Promise<T[]>;

type Stamp = number | null | undefined;
const stamped = (s: Stamp) => s != null;

/**
 * Spec 204 slice 3 step 3.5 (item 12): a ledger row or routing patch stamped with a custody
 * generation is written only at the account's current generation. A stale holder's late batch
 * is refused at ingest, so it is never stored and triggers no downstream job. In a request that
 * carries any stamp, an unstamped row or patch for a custody-managed account is refused too.
 *
 * Atomic (review 863-m1): the generations are read FOR SHARE in the same transaction as the
 * insert or update, so an acquire cannot advance a generation between the check and the write.
 * A stamp is refused when the caller's gateway row does not resolve or the account has no
 * managed custody row: a stamp is only valid against a current generation.
 *
 * shortcut: a request with no stamp skips the check (one query saved per legacy ingest); once
 * every producer stamps (Spec 200 per-producer ingest), check every batch with a WhatsApp or
 * Telegram row. TODO(handoff): see meta proposals/2026-12-15-spec204-slice3-custody-open-items.md.
 */
export function custodyLedgerFence(
  orgId: string,
  serverId: string,
  rows: IngestRow[],
  patches: RoutingPatch[],
) {
  const refusedRows = new Set<string>();
  const refusedPatches = new Set<string>();
  const active =
    rows.some((r) => stamped(r.custodyGeneration)) ||
    patches.some((p) => stamped(p.custodyGeneration));

  /** Current generation per `plugin:account`, locked FOR SHARE; null = gateway unresolved. */
  async function generations(tx: Pick<LedgerTx, 'execute'>, keys: string[]) {
    const gateways = (await tx.execute(sql`
      select channel from gateway
       where org_id = ${orgId}::uuid and (legacy_server_id = ${serverId} or id::text = ${serverId})
       limit 2
    `)) as unknown as Array<{ channel: string }>;
    if (gateways.length !== 1) return null;
    const environment = gateways[0].channel === 'dev' ? 'dev' : 'prd';
    if (keys.length === 0) return new Map<string, number>();
    const current = (await tx.execute(sql`
      select c.plugin, c.account_id, c.generation
        from account_custody c
       where c.org_id = ${orgId}::uuid and c.mode = 'managed' and c.environment = ${environment}
         and (c.plugin || ':' || c.account_id) in (
           select jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))
       for share
    `)) as unknown as Array<{ plugin: string; account_id: string; generation: string | number }>;
    return new Map(current.map((c) => [`${c.plugin}:${c.account_id}`, Number(c.generation)]));
  }

  const admits = (stamp: Stamp, generation: number | undefined, resolved: boolean) =>
    stamped(stamp)
      ? resolved && generation !== undefined && stamp === generation
      : generation === undefined;

  const admitRows: LedgerAdmit<IngestRow> = async (tx, batch) => {
    refusedRows.clear();
    const keyOf = (r: IngestRow) =>
      CUSTODY_PLUGINS.has(r.channel) && r.accountId ? `${r.channel}:${r.accountId}` : null;
    const keys = [...new Set(batch.map(keyOf).filter((k): k is string => k !== null))];
    const current = await generations(tx, keys);
    return batch.filter((r) => {
      const key = keyOf(r);
      const ok = admits(r.custodyGeneration, key ? current?.get(key) : undefined, current !== null);
      if (!ok) refusedRows.add(r.clientId);
      return ok;
    });
  };

  // Review 863-m2: a patch names a stored row, so its account is that row's account.
  // TODO(handoff): the Gateway ledger (gw #431) must stamp routing patches and drop the
  // `refusedPatchClientIds` the ingest answers; until it does, its unstamped patches for a
  // managed account are refused in any stamped request. Ledger: meta proposals/2026-12-15-spec204-slice3-custody-open-items.md.
  const admitPatches: LedgerAdmit<RoutingPatch> = async (tx, batch) => {
    refusedPatches.clear();
    const targets = (await tx.execute(sql`
      select m.client_id, m.channel, m.account_id from messages m
       where m.org_id = ${orgId}::uuid and m.client_id in (
         select jsonb_array_elements_text(${JSON.stringify(batch.map((p) => p.clientId))}::text::jsonb))
    `)) as unknown as Array<{ client_id: string; channel: string; account_id: string | null }>;
    const keyOf = new Map(
      targets
        .filter((t) => CUSTODY_PLUGINS.has(t.channel) && t.account_id)
        .map((t) => [t.client_id, `${t.channel}:${t.account_id}`]),
    );
    const current = await generations(tx, [...new Set(keyOf.values())]);
    return batch.filter((p) => {
      const key = keyOf.get(p.clientId);
      const ok = admits(p.custodyGeneration, key ? current?.get(key) : undefined, current !== null);
      if (!ok) refusedPatches.add(p.clientId);
      return ok;
    });
  };

  return {
    admitRows: active ? admitRows : undefined,
    admitPatches: active ? admitPatches : undefined,
    refusedRowIds: () => [...refusedRows],
    refusedPatchIds: () => [...refusedPatches],
  };
}

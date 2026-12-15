import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import type { IngestRow } from '$server/services/messages.service';

const CUSTODY_PLUGINS = new Set(['whatsapp', 'telegram']);

/**
 * Spec 204 slice 3 step 3.5 (item 12): a ledger row stamped with a custody generation is
 * accepted only at the account's current generation. A stale holder's late batch is refused
 * at ingest, so it is never stored and triggers no downstream job. In a batch that carries
 * any stamp, an unstamped row for a custody-managed account is refused too.
 *
 * shortcut: an all-unstamped batch skips the check (one query saved per legacy ingest); once
 * every producer stamps (Spec 200 per-producer ingest), check every batch with a WhatsApp or
 * Telegram row. TODO(handoff): see meta proposals/2026-12-15-spec204-slice3-custody-open-items.md.
 */
export async function fenceCustodyGeneration(
  orgId: string,
  serverId: string,
  rows: IngestRow[],
): Promise<{ rows: IngestRow[]; refusedClientIds: string[] }> {
  const candidates = rows.filter((r) => CUSTODY_PLUGINS.has(r.channel) && r.accountId);
  if (!candidates.some((r) => r.custodyGeneration != null)) {
    return { rows, refusedClientIds: [] };
  }
  const db = getCoreDb();
  const keys = [...new Set(candidates.map((r) => `${r.channel}:${r.accountId}`))];
  const current = await db.execute<{
    plugin: string;
    account_id: string;
    generation: string | number;
  }>(sql`
    select c.plugin, c.account_id, c.generation
      from account_custody c
      join gateway g on (g.legacy_server_id = ${serverId} or g.id::text = ${serverId})
     where c.org_id = ${orgId}::uuid and c.mode = 'managed'
       and c.environment = case when g.channel = 'dev' then 'dev' else 'prd' end
       and (c.plugin || ':' || c.account_id) in (
         select jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))
  `);
  const generationOf = new Map(
    current.map((c) => [`${c.plugin}:${c.account_id}`, Number(c.generation)]),
  );
  const refused: string[] = [];
  const kept = rows.filter((r) => {
    const generation = r.accountId ? generationOf.get(`${r.channel}:${r.accountId}`) : undefined;
    if (generation === undefined || r.custodyGeneration === generation) return true;
    refused.push(r.clientId);
    return false;
  });
  return { rows: kept, refusedClientIds: refused };
}

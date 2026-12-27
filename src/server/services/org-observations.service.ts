/**
 * Spec 204 slice 2, step 2.5 (S2-T5): agent observations imported from Gateway source stores
 * into `org_agent_observations`. minion-meta specs/204-gateway-replica-parity/spec.md,
 * "Data homes, writers and FACES stop/restore", observations row.
 *
 * - A row is keyed by org, logical binding, source lineage and the store's legacy row ID, so
 *   two independent stores that both start at row 1 never collide.
 * - A lineage must be registered (verified) for the org before anything imports from it.
 * - An import is idempotent: the same row again is acknowledged without a second copy; a
 *   different row under the same key is held as a conflict, never overwritten.
 * - A row for an agent that is not the org's agent on this binding is held.
 * - The lineage position advances only past rows the Hub holds without a gap, so after a
 *   partial acknowledgement or a restore the source resumes from the Hub's position and
 *   retries what is missing.
 *
 * Writes commit only for a placed org while the binding's `observations` family is
 * `canonical` at the caller's revision. Nothing calls this yet.
 * TODO(handoff): no route or Gateway exporter calls importObservations, and no operator
 * command registers a lineage. minion-meta proposals/2026-12-19-spec204-steps-2-4-2-5-open-items.md
 */
import { getPgClient } from '$server/db/pg-pool';
import { sha256, stableJson } from '$server/ops/spec204-shadow/contract';
import { BindingRefusal, admitWrite, type WriteScope } from './logical-binding.service';

export interface ObservationRow {
  legacyRowId: number;
  agentId: string;
  observedAt: string;
  observation: Record<string, unknown>;
}

export interface ObservationImport {
  acked: number[];
  held: Array<{ legacyRowId: number; code: 'invalid' | 'unknown-agent' | 'conflict' }>;
  /** Highest legacy row ID up to which this lineage has no gap in the Hub. */
  position: number;
}

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export async function importObservations(
  scope: WriteScope & { lineage: string },
  rows: ObservationRow[],
): Promise<ObservationImport> {
  return getPgClient().begin(async (tx) => {
    await admitWrite(tx, 'observations', scope);
    const key = { org: scope.orgId, gateway: scope.gatewayId, lineage: scope.lineage };
    const [source] = await tx<{ acked_row_id: string }[]>`
      select acked_row_id from public.org_observation_sources
      where org_id = ${key.org} and gateway_id = ${key.gateway} and source_lineage = ${key.lineage}
      for update`;
    if (!source) throw new BindingRefusal('unverified-lineage');
    const agents = new Set(
      (
        await tx<{ agent_id: string }[]>`
          select agent_id from public.org_agent_runtime
          where org_id = ${key.org} and gateway_id = ${key.gateway}`
      ).map((r) => r.agent_id),
    );

    const result: ObservationImport = { acked: [], held: [], position: 0 };
    for (const row of [...rows].sort((a, b) => a.legacyRowId - b.legacyRowId)) {
      const observedAt = new Date(row.observedAt);
      if (
        !Number.isSafeInteger(row.legacyRowId) ||
        row.legacyRowId < 1 ||
        !AGENT_ID.test(row.agentId) ||
        Number.isNaN(observedAt.getTime()) ||
        typeof row.observation !== 'object' ||
        row.observation === null ||
        Array.isArray(row.observation)
      ) {
        result.held.push({ legacyRowId: row.legacyRowId, code: 'invalid' });
        continue;
      }
      if (!agents.has(row.agentId)) {
        result.held.push({ legacyRowId: row.legacyRowId, code: 'unknown-agent' });
        continue;
      }
      const digest = sha256(
        stableJson({
          agentId: row.agentId,
          observedAt: observedAt.toISOString(),
          observation: row.observation,
        }),
      );
      const [stored] = await tx<{ digest: string }[]>`
        with inserted as (
          insert into public.org_agent_observations (org_id, gateway_id, source_lineage,
            legacy_row_id, agent_id, digest, observation, observed_at)
          values (${key.org}, ${key.gateway}, ${key.lineage}, ${row.legacyRowId}, ${row.agentId},
            ${digest}, ${JSON.stringify(row.observation)}::jsonb, ${observedAt.toISOString()})
          on conflict do nothing returning digest)
        select digest from inserted
        union all
        select digest from public.org_agent_observations
        where org_id = ${key.org} and gateway_id = ${key.gateway} and source_lineage = ${key.lineage}
          and legacy_row_id = ${row.legacyRowId} and not exists (select 1 from inserted)`;
      if (stored?.digest === digest) result.acked.push(row.legacyRowId);
      else result.held.push({ legacyRowId: row.legacyRowId, code: 'conflict' });
    }

    let position = Number(source.acked_row_id);
    const held = await tx<{ legacy_row_id: string }[]>`
      select legacy_row_id from public.org_agent_observations
      where org_id = ${key.org} and gateway_id = ${key.gateway} and source_lineage = ${key.lineage}
        and legacy_row_id > ${position} order by legacy_row_id`;
    for (const r of held) {
      if (Number(r.legacy_row_id) !== position + 1) break;
      position += 1;
    }
    await tx`
      update public.org_observation_sources set acked_row_id = ${position}, updated_at = now()
      where org_id = ${key.org} and gateway_id = ${key.gateway} and source_lineage = ${key.lineage}`;
    result.position = position;
    return result;
  });
}

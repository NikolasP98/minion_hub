/**
 * Spec 204 slice 2, step 2.2 (S2-T2): one logical Gateway binding served by
 * interchangeable replicas. minion-meta specs/204-gateway-replica-parity, plan
 * "Slice 2, step 2.2".
 *
 * - A replica authenticates with its own workload bearer (stored hashed). Every
 *   workload of one binding names the same canonical `gateway.id`, so both
 *   replicas read the same rows and the same per-org revisions.
 * - The snapshot is one repeatable-read read-only transaction: channels, org
 *   agents, org jobs and revisions all come from the same committed state.
 * - Agents and jobs are org-keyed, so two orgs may use the same selector. A
 *   channel account names one physical account, so one claimed by two orgs on
 *   the same binding is parked: served to no org, reported by family and
 *   selector only (the Gateway mirror would otherwise keep the last one).
 * - Writers for agents and cron commit only when the family's cutover record is
 *   `canonical` at the revision the caller read, and only for an org placed on
 *   the binding (an `org_binding_placement` row). The cutover row is read `for share`,
 *   so a mode switch waits for in-flight writes and later writes see the switch.
 *
 * Nothing here is wired to a production writer: no route writes agents or jobs.
 * TODO(handoff): no Hub route calls writeOrgAgent/writeOrgCronJob, no workload identity is
 * issued, and the Gateway does not consume v2 yet (org-keyed mirror, parked selectors, older
 * revisions ignored). minion-meta proposals/2026-12-14-spec204-step-2-2-open-items.md
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { getPgClient } from '$server/db/pg-pool';
import { toResolvedChannels, type HydrationItem } from './channel-projection';

export type CutoverFamily = 'agents' | 'cron' | 'pairing' | 'observations';
export type CutoverMode = 'incumbent' | 'held' | 'canonical';
export type BindingRefusalCode =
  | 'not-placed'
  | 'family-incumbent'
  | 'family-held'
  | 'stale-cutover'
  | 'unknown-agent'
  // Steps 2.4 and 2.5 (scoped-pairing.service.ts, org-observations.service.ts).
  | 'unknown-channel'
  | 'ambiguous-channel'
  | 'stale-binding'
  | 'unknown-request'
  | 'stale-request'
  | 'expired-request'
  | 'code-mismatch'
  | 'unverified-lineage';

export class BindingRefusal extends Error {
  constructor(readonly code: BindingRefusalCode) {
    super(code);
    this.name = 'BindingRefusal';
  }
}

export interface WorkloadIdentity {
  workloadId: string;
  gatewayId: string;
}

export interface OrgBindingState {
  orgId: string;
  /** 0 = no committed change since the revision triggers were installed. */
  revision: number;
  channels: HydrationItem[];
  agents: Array<{ agentId: string; policy: Record<string, unknown> }>;
  jobs: Array<{ jobId: string; agentId: string; schedule: string; enabled: boolean }>;
}

export interface BindingSnapshot {
  version: 2;
  gatewayId: string;
  /** Families with a cutover record; a missing family is `incumbent`. */
  families: Array<{ family: CutoverFamily; mode: CutoverMode; revision: number }>;
  orgs: OrgBindingState[];
  parked: Array<{ family: 'channel'; selector: string }>;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Bearer → workload identity, or null. A revoked row stops authenticating at once (no cache). */
export async function resolveWorkloadIdentity(
  authorization: string | null,
): Promise<WorkloadIdentity | null> {
  if (!authorization?.startsWith('Bearer ')) return null;
  const token = authorization.slice(7).trim();
  if (!token) return null;
  const [row] = await getPgClient()<{ id: string; gateway_id: string }[]>`
    select id, gateway_id from public.gateway_workload_identity
    where token_sha256 = ${sha256(token)} and revoked_at is null`;
  return row ? { workloadId: row.id, gatewayId: row.gateway_id } : null;
}

interface ChannelRow {
  type: string;
  account_id: string | null;
  tenant_id: string;
  enabled: boolean;
  allow_from: string[] | null;
  group_allow_from: string[] | null;
  require_mention: boolean;
  replies: string;
  settings: unknown;
  auth_ref: string | null;
  owner_profile_id: string | null;
}

/** One committed view of a logical binding, org-keyed, with colliding channel accounts parked. */
export async function readBindingSnapshot(
  gatewayId: string,
  aiAllowed: (orgId: string) => Promise<boolean>,
): Promise<BindingSnapshot> {
  const read = await getPgClient().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      const channels = await tx<ChannelRow[]>`
      select type, account_id, tenant_id, enabled, allow_from, group_allow_from, require_mention,
        replies, settings, auth_ref, owner_profile_id
      from public.channels where gateway_id = ${gatewayId} order by tenant_id, type, account_id`;
      const agents = await tx<
        { org_id: string; agent_id: string; policy: Record<string, unknown> }[]
      >`
      select org_id, agent_id, policy from public.org_agent_runtime
      where gateway_id = ${gatewayId} order by org_id, agent_id`;
      const jobs = await tx<
        { org_id: string; job_id: string; agent_id: string; schedule: string; enabled: boolean }[]
      >`
      select org_id, job_id, agent_id, schedule, enabled from public.org_cron_jobs
      where gateway_id = ${gatewayId} order by org_id, job_id`;
      const revisions = await tx<{ org_id: string; revision: string }[]>`
      select org_id, revision from public.gateway_org_revision where gateway_id = ${gatewayId}`;
      const families = await tx<{ family: CutoverFamily; mode: CutoverMode; revision: string }[]>`
      select family, mode, revision from public.gateway_family_cutover
      where gateway_id = ${gatewayId} order by family`;
      return { channels, agents, jobs, revisions, families };
    },
  );

  const claimants = new Map<string, Set<string>>();
  for (const row of read.channels) {
    if (!row.account_id) continue;
    const key = `${row.type}:${row.account_id}`;
    claimants.set(key, (claimants.get(key) ?? new Set()).add(row.tenant_id));
  }
  const parkedKeys = [...claimants].filter(([, orgs]) => orgs.size > 1).map(([key]) => key);
  const parked = new Set(parkedKeys);

  const orgIds = [
    ...new Set([
      ...read.channels.map((r) => r.tenant_id),
      ...read.agents.map((r) => r.org_id),
      ...read.jobs.map((r) => r.org_id),
      ...read.revisions.map((r) => r.org_id),
    ]),
  ].sort();
  const revisionOf = new Map(read.revisions.map((r) => [r.org_id, Number(r.revision)]));
  const ai = new Map(await Promise.all(orgIds.map(async (o) => [o, await aiAllowed(o)] as const)));

  const orgs = orgIds.map((orgId) => ({
    orgId,
    revision: revisionOf.get(orgId) ?? 0,
    channels: toResolvedChannels(
      read.channels
        .filter((r) => r.tenant_id === orgId && !parked.has(`${r.type}:${r.account_id}`))
        .map((r) => ({
          type: r.type,
          accountId: r.account_id,
          tenantId: r.tenant_id,
          enabled: r.enabled,
          allowFrom: r.allow_from,
          groupAllowFrom: r.group_allow_from,
          requireMention: r.require_mention,
          replies: r.replies,
          settings: r.settings,
          authRef: r.auth_ref,
          ownerProfileId: r.owner_profile_id,
        })),
      ai,
    ),
    agents: read.agents
      .filter((r) => r.org_id === orgId)
      .map((r) => ({ agentId: r.agent_id, policy: r.policy })),
    jobs: read.jobs
      .filter((r) => r.org_id === orgId)
      .map((r) => ({
        jobId: r.job_id,
        agentId: r.agent_id,
        schedule: r.schedule,
        enabled: r.enabled,
      })),
  }));
  return {
    version: 2,
    gatewayId,
    families: read.families.map((f) => ({ ...f, revision: Number(f.revision) })),
    orgs,
    parked: parkedKeys.sort().map((selector) => ({ family: 'channel' as const, selector })),
  };
}

/** Operator switch: compare-and-set a family's mode. Expected revision 0 = no record yet. */
export async function switchFamily(
  gatewayId: string,
  family: CutoverFamily,
  mode: CutoverMode,
  expectedRevision: number,
): Promise<number> {
  const sql = getPgClient();
  const [row] =
    expectedRevision === 0
      ? await sql<{ revision: string }[]>`
          insert into public.gateway_family_cutover (gateway_id, family, mode)
          values (${gatewayId}, ${family}, ${mode}) on conflict do nothing returning revision`
      : await sql<{ revision: string }[]>`
          update public.gateway_family_cutover
          set mode = ${mode}, revision = revision + 1, updated_at = now()
          where gateway_id = ${gatewayId} and family = ${family} and revision = ${expectedRevision}
          returning revision`;
  if (!row) throw new BindingRefusal('stale-cutover');
  return Number(row.revision);
}

export interface WriteScope {
  /** Verified org of the caller (CoreCtx), never taken from the request body. */
  orgId: string;
  gatewayId: string;
  /** The cutover revision the caller read before deciding to write. */
  cutoverRevision: number;
}

export async function admitWrite(
  tx: postgres.TransactionSql,
  family: CutoverFamily,
  scope: WriteScope,
) {
  // Placement is its own operator-written record, never the health lease. `for share`
  // makes a concurrent un-placement wait for this write.
  const [placed] = await tx`
    select 1 from public.org_binding_placement
    where org_id = ${scope.orgId} and gateway_id = ${scope.gatewayId} for share`;
  if (!placed) throw new BindingRefusal('not-placed');
  const [cutover] = await tx<{ mode: CutoverMode; revision: string }[]>`
    select mode, revision from public.gateway_family_cutover
    where gateway_id = ${scope.gatewayId} and family = ${family} for share`;
  const mode = cutover?.mode ?? 'incumbent';
  if (mode !== 'canonical') throw new BindingRefusal(`family-${mode}`);
  if (Number(cutover!.revision) !== scope.cutoverRevision)
    throw new BindingRefusal('stale-cutover');
}

export async function orgRevision(tx: postgres.TransactionSql, scope: WriteScope): Promise<number> {
  // The revision triggers are deferred to commit; fire this transaction's pending bump now
  // (its only data row is already written and locked) so the caller gets its own revision.
  await tx`set constraints all immediate`;
  const [row] = await tx<{ revision: string }[]>`
    select revision from public.gateway_org_revision
    where gateway_id = ${scope.gatewayId} and org_id = ${scope.orgId}`;
  return Number(row?.revision ?? 0);
}

/** Upsert (policy) or delete (null) one org's agent. Returns the org revision it committed. */
export async function writeOrgAgent(
  scope: WriteScope,
  agentId: string,
  policy: Record<string, unknown> | null,
): Promise<number> {
  return getPgClient().begin(async (tx) => {
    await admitWrite(tx, 'agents', scope);
    if (policy === null) {
      await tx`delete from public.org_agent_runtime
        where org_id = ${scope.orgId} and gateway_id = ${scope.gatewayId} and agent_id = ${agentId}`;
    } else {
      await tx`insert into public.org_agent_runtime (org_id, gateway_id, agent_id, policy)
        values (${scope.orgId}, ${scope.gatewayId}, ${agentId}, ${JSON.stringify(policy)}::jsonb)
        on conflict (org_id, gateway_id, agent_id)
        do update set policy = excluded.policy, updated_at = now()`;
    }
    return orgRevision(tx, scope);
  });
}

/** Upsert or delete (null) one org's cron job. The job may only name the same org's agent. */
export async function writeOrgCronJob(
  scope: WriteScope,
  jobId: string,
  job: { agentId: string; schedule: string; enabled: boolean } | null,
): Promise<number> {
  return getPgClient().begin(async (tx) => {
    await admitWrite(tx, 'cron', scope);
    if (job === null) {
      await tx`delete from public.org_cron_jobs
        where org_id = ${scope.orgId} and gateway_id = ${scope.gatewayId} and job_id = ${jobId}`;
    } else {
      const [agent] = await tx`
        select 1 from public.org_agent_runtime
        where org_id = ${scope.orgId} and gateway_id = ${scope.gatewayId} and agent_id = ${job.agentId}`;
      if (!agent) throw new BindingRefusal('unknown-agent');
      await tx`insert into public.org_cron_jobs (org_id, gateway_id, job_id, agent_id, schedule, enabled)
        values (${scope.orgId}, ${scope.gatewayId}, ${jobId}, ${job.agentId}, ${job.schedule}, ${job.enabled})
        on conflict (org_id, gateway_id, job_id) do update
        set agent_id = excluded.agent_id, schedule = excluded.schedule, enabled = excluded.enabled,
          updated_at = now()`;
    }
    return orgRevision(tx, scope);
  });
}

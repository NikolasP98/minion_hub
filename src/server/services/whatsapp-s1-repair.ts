import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { withOrg, type LedgerTx } from '$server/db/pg-ledger-client';
import { bustCrmList } from './crm-contacts.service';
import { bustMessageCaches } from './messages.service';

const CHUNK_SIZE = 24;
const MAX_CHUNKS = 12;
const TICK_BUDGET_MS = 8000;

type WorkKey = { org_id: string; binding_id: string; operation_id: string };
type Evidence = WorkKey & {
  account_id: string;
  gateway_id: string;
  carrier_id: string;
  old_chat_id: string;
  phone_chat_id: string;
};
type Owner = {
  external_id: string;
  identity_id: string;
  contact_id: string;
  owner_id: string | null;
  deleted_at: string | null;
};

type Decision = {
  phone_chat_id: string;
  status: 'deferred' | 'moving' | 'paused' | 'complete';
  old_identity_id: string | null;
  old_contact_id: string | null;
  old_owner_id: string | null;
  phone_identity_id: string | null;
  phone_contact_id: string | null;
  phone_owner_id: string | null;
  rows_moved: string;
};

class RepairAuthorityExpired extends Error {}

function sameOwners(decision: Decision, old: Owner | undefined, phone: Owner | undefined): boolean {
  return (
    decision.old_identity_id === (old?.identity_id ?? null) &&
    decision.old_contact_id === (old?.contact_id ?? null) &&
    decision.old_owner_id === (old?.owner_id ?? null) &&
    decision.phone_identity_id === (phone?.identity_id ?? null) &&
    decision.phone_contact_id === (phone?.contact_id ?? null) &&
    decision.phone_owner_id === (phone?.owner_id ?? null)
  );
}

function workWhere(key: WorkKey) {
  return sql`org_id = ${key.org_id} and binding_id = ${key.binding_id}::uuid
    and operation_id = ${key.operation_id}`;
}

/** Bounded metadata-only lookup. It never reads message payloads across orgs. */
async function nextEvidence(workerRef: string): Promise<WorkKey | undefined> {
  const [next] = await getCoreDb().execute<WorkKey>(sql`
    select org_id, binding_id, operation_id
    from whatsapp_s1_mapping_evidence
    where processed_at is null and next_attempt_at <= clock_timestamp()
      and exists (
        select 1 from whatsapp_s1_admission where active_worker_ref = ${workerRef} and open
      )
    order by next_attempt_at, org_id, binding_id, operation_id
    limit 1
  `);
  return next;
}

async function lockActiveWorker(tx: LedgerTx, workerRef: string): Promise<boolean> {
  const [floor] = await tx.execute<{ active_worker_ref: string }>(sql`
    select active_worker_ref from whatsapp_s1_admission
    where active_worker_ref = ${workerRef} and open
    limit 1
    for share
  `);
  return Boolean(floor);
}

async function deferEvidence(key: WorkKey, workerRef: string): Promise<void> {
  let workerAdmitted = false;
  await withOrg(
    key.org_id,
    async (tx) => {
      if (!workerAdmitted) return;
      await tx.execute(sql`
      update whatsapp_s1_mapping_evidence
      set next_attempt_at = clock_timestamp() + interval '1 minute'
      where ${workWhere(key)} and processed_at is null
    `);
    },
    async (tx) => {
      await tx.execute(sql`set local lock_timeout = '300ms'`);
      await tx.execute(sql`set local statement_timeout = '1s'`);
      workerAdmitted = await lockActiveWorker(tx, workerRef);
    },
  );
}

async function finishEvidence(tx: LedgerTx, key: WorkKey): Promise<void> {
  await tx.execute(sql`
    update whatsapp_s1_mapping_evidence set processed_at = clock_timestamp()
    where ${workWhere(key)}
  `);
}

/**
 * One bounded transaction. A missed scheduling signal is harmless because the
 * durable marker stays pending until this worker commits a decision or chunk.
 */
export async function advanceWhatsAppS1Repair(key: WorkKey, workerRef: string): Promise<number> {
  if (!/^[0-9a-f]{40}$/.test(workerRef)) return 0;
  let authority: { revision: string; expires_at: string } | undefined;
  let workerAdmitted = false;
  const outcome = await withOrg(
    key.org_id,
    async (tx) => {
      if (!workerAdmitted) return 0;
      if (!authority) return 'unavailable' as const;
      const [evidence] = await tx.execute<Evidence>(sql`
        select org_id, binding_id, operation_id, gateway_id, account_id,
          carrier_id, old_chat_id, phone_chat_id
        from whatsapp_s1_mapping_evidence
        where ${workWhere(key)} and processed_at is null
        for update skip locked
      `);
      if (!evidence) return 0;

      const count = await repairChunk(tx, evidence, authority.revision);
      const [valid] = await tx.execute<{ current: boolean }>(sql`
        select ${authority.expires_at}::timestamptz > clock_timestamp() as current
      `);
      if (!valid?.current) throw new RepairAuthorityExpired();
      return count;
    },
    async (tx) => {
      await tx.execute(sql`set local lock_timeout = '300ms'`);
      await tx.execute(sql`set local statement_timeout = '2s'`);
      // Each locked row must still match the original canonical org,
      // receiving account and grant. A renewed lease keeps the stable ID.
      [authority] = await tx.execute<{ revision: string; expires_at: string }>(sql`
        select authority.revision::text as revision, authority.expires_at::text as expires_at
        from whatsapp_s1_mapping_evidence evidence
        join whatsapp_s1_ingest_grants authority
          on authority.id = evidence.binding_id and authority.org_id::text = evidence.org_id
          and authority.gateway_id = evidence.gateway_id and authority.account_id = evidence.account_id
        join organizations o on o.id = authority.org_id and o.status = 'active'
        join gateway g on g.id = authority.gateway_id and g.org_id = authority.org_id
        join channels c
          on c.id = authority.channel_id and c.tenant_id = authority.org_id
          and c.gateway_id = authority.gateway_id and c.account_id = authority.account_id
          and c.type = 'whatsapp' and c.enabled
        join gateway_org_revision policy
          on policy.org_id = authority.org_id and policy.gateway_id = authority.gateway_id
          and policy.revision = authority.policy_revision
        where evidence.org_id = ${key.org_id}
          and evidence.binding_id = ${key.binding_id}::uuid
          and evidence.operation_id = ${key.operation_id}
          and evidence.processed_at is null
          and authority.revoked_at is null and authority.expires_at > clock_timestamp()
        for share of authority, o, g, c, policy
      `);
      workerAdmitted = await lockActiveWorker(tx, workerRef);
    },
  );
  if (outcome === 'unavailable') {
    await deferEvidence(key, workerRef);
    return 0;
  }
  return outcome;
}

async function repairChunk(tx: LedgerTx, evidence: Evidence, revision: string): Promise<number> {
  const {
    org_id: org,
    account_id: account,
    old_chat_id: oldKey,
    phone_chat_id: phoneKey,
  } = evidence;
  const threadKey = JSON.stringify(['whatsapp-s1-repair', org, 'whatsapp', account, oldKey]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${threadKey}, 0))`);
  const decisionWhere = sql`org_id = ${org} and account_id = ${account}
    and channel = 'whatsapp' and old_chat_id = ${oldKey}`;
  const [prior] = await tx.execute<Decision>(sql`
    select phone_chat_id, status, old_identity_id, old_contact_id, old_owner_id,
      phone_identity_id, phone_contact_id, phone_owner_id, rows_moved::text
    from whatsapp_s1_repair_decisions where ${decisionWhere}
  `);
  if (prior && prior.phone_chat_id !== phoneKey && prior.status !== 'deferred') {
    await finishEvidence(tx, evidence);
    return 0;
  }
  // An explicit fence works for absent identities. NOWAIT on existing contact
  // rows keeps the owner check deadlock-free with a writer already at merge.
  await tx.execute(sql`
    select lock_whatsapp_s1_crm_addresses(${org}, array[${oldKey}, ${phoneKey}]::text[])
  `);
  const owners = await tx.execute<Owner>(sql`
    select i.external_id, i.id as identity_id, i.contact_id, c.owner_id, c.deleted_at::text
    from crm_contact_identities i
    join crm_contacts c on c.id = i.contact_id and c.org_id = i.org_id
    where i.org_id = ${org} and i.channel = 'whatsapp' and i.external_id in (${oldKey}, ${phoneKey})
    for share of c nowait
  `);
  const old = owners.find((owner) => owner.external_id === oldKey);
  const phone = owners.find((owner) => owner.external_id === phoneKey);
  const hasProgress = prior && prior.rows_moved !== '0';
  if (hasProgress && (!sameOwners(prior, old, phone) || old?.deleted_at || phone?.deleted_at)) {
    await tx.execute(sql`
      update whatsapp_s1_repair_decisions set status = 'paused', updated_at = clock_timestamp()
      where ${decisionWhere}
    `);
    await finishEvidence(tx, evidence);
    return 0;
  }

  // Accepting a carrier does not require it to be retained forever. If it was
  // removed, do not use the old proof to start or continue a mutation.
  const [carrier] = await tx.execute<{ id: string }>(sql`
    select id from messages
    where org_id = ${org} and id = ${evidence.carrier_id}::uuid and account_id = ${account}
      and channel = 'whatsapp' and is_group is not true and chat_id in (${oldKey}, ${phoneKey})
    for share
  `);
  if (!carrier) {
    await finishEvidence(tx, evidence);
    return 0;
  }

  const hasConflict = Boolean(
    old?.deleted_at || phone?.deleted_at || (old && phone && old.contact_id !== phone.contact_id),
  );
  await tx.execute(sql`
    insert into whatsapp_s1_repair_decisions
      (org_id, account_id, old_chat_id, phone_chat_id, status, old_identity_id, old_contact_id,
       old_owner_id, phone_identity_id, phone_contact_id, phone_owner_id, attempt_revision)
    values (${org}, ${account}, ${oldKey}, ${phoneKey}, ${hasConflict ? 'deferred' : 'moving'},
      ${old?.identity_id ?? null}::uuid, ${old?.contact_id ?? null}::uuid, ${old?.owner_id ?? null}::uuid,
      ${phone?.identity_id ?? null}::uuid, ${phone?.contact_id ?? null}::uuid,
      ${phone?.owner_id ?? null}::uuid, ${revision}::bigint)
    on conflict (org_id, account_id, channel, old_chat_id) do update set
      phone_chat_id = excluded.phone_chat_id, status = excluded.status,
      old_identity_id = excluded.old_identity_id, old_contact_id = excluded.old_contact_id,
      old_owner_id = excluded.old_owner_id, phone_identity_id = excluded.phone_identity_id,
      phone_contact_id = excluded.phone_contact_id, phone_owner_id = excluded.phone_owner_id,
      attempt_revision = excluded.attempt_revision, updated_at = clock_timestamp()
  `);
  if (hasConflict) {
    await finishEvidence(tx, evidence);
    return 0;
  }

  const selected = await tx.execute<{ id: string }>(sql`
    select id from messages
    where org_id = ${org} and account_id = ${account} and channel = 'whatsapp'
      and chat_id = ${oldKey} and is_group is not true
    order by id limit ${CHUNK_SIZE} for update
  `);
  const ids = selected.map(({ id }) => id);
  if (ids.length) {
    const selectedIds = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`,`,
    );
    await tx.execute(sql`
      insert into whatsapp_s1_action_chat_keys (org_id, message_id, original_chat_id)
      select org_id, id, chat_id from messages
      where org_id = ${org} and id in (${selectedIds})
      on conflict (org_id, message_id) do nothing
    `);
    // Only the display chat identity on these already locked rows changes.
    await tx.execute(sql`
      update messages set chat_id = ${phoneKey}
      where org_id = ${org} and id in (${selectedIds})
        and account_id = ${account} and channel = 'whatsapp' and chat_id = ${oldKey}
    `);
  }
  const complete = ids.length < CHUNK_SIZE;
  await tx.execute(sql`
    update whatsapp_s1_repair_decisions
    set status = ${complete ? 'complete' : 'moving'}, rows_moved = rows_moved + ${ids.length},
      updated_at = clock_timestamp()
    where ${decisionWhere}
  `);
  if (complete) await finishEvidence(tx, evidence);
  return ids.length;
}

/** Reconcile from durable state on the existing authenticated worker tick. */
export async function runWhatsAppS1RepairTick(workerRef: string | undefined): Promise<number> {
  if (!workerRef || !/^[0-9a-f]{40}$/.test(workerRef)) return 0;
  const deadline = performance.now() + TICK_BUDGET_MS;
  const movedOrgs = new Set<string>();
  let moved = 0;
  try {
    for (let step = 0; step < MAX_CHUNKS && performance.now() < deadline; step++) {
      const key = await nextEvidence(workerRef);
      if (!key) break;
      try {
        const count = await advanceWhatsAppS1Repair(key, workerRef);
        moved += count;
        if (count) movedOrgs.add(key.org_id);
      } catch (error) {
        // Requeue in a separate transaction. Even if that update also fails,
        // the accepted marker remains pending for the next worker invocation.
        await deferEvidence(key, workerRef);
        if (!(error instanceof RepairAuthorityExpired)) {
          console.warn('[whatsapp-s1] detached repair deferred after transaction failure');
        }
      }
    }
  } finally {
    await Promise.allSettled(
      [...movedOrgs].flatMap((org) => [bustMessageCaches(org), bustCrmList(org)]),
    );
  }
  return moved;
}

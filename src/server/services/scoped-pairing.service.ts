/**
 * Spec 204 slice 2, step 2.4 (S2-T4): pairing for replicas of one logical binding.
 * minion-meta specs/204-gateway-replica-parity/spec.md, "Logical Hub binding and pairing".
 *
 * Every read, prune, create, refresh and approval is bound to one channel row on the
 * binding, its owning org (placed on the binding), the `pairing` cutover revision the caller
 * read, and for an approval the request ID, its code generation and the org revision.
 * - A channel account that two orgs claim on the binding is ambiguous: refused before any
 *   prune or write, as the v2 snapshot parks it.
 * - All pairing writes for one channel take its row `for update`, so they serialize with
 *   each other and with channel edits (allowlist, claim, settings). A placement removal or a
 *   cutover switch waits for an in-flight write (`for share` in admitWrite) and later writes
 *   see it.
 * - A refresh issues a new code at generation + 1 and keeps the original expiry, so an
 *   approval for the old code cannot consume the new request.
 * - Approval checks current authority, the exact unexpired request generation and the code
 *   proof, then updates the allowlist, consumes the request and writes its receipt in one
 *   transaction. A retry of a committed approval returns the receipt and changes nothing.
 *
 * Reached only through a workload identity (none is issued) while the binding's `pairing`
 * family is `canonical` (no cutover row exists). The legacy gateway-token path in
 * channel-pairing.service.ts is unchanged.
 * TODO(handoff): the Gateway does not call this path yet (v2 consumer, minion-ai #949), and a
 * human approval through the Hub UI (profile grant, active org) is not built. minion-meta
 * proposals/2026-12-19-spec204-steps-2-4-2-5-open-items.md
 */
import { timingSafeEqual } from 'node:crypto';
import { error, json } from '@sveltejs/kit';
import type postgres from 'postgres';
import { getPgClient } from '$server/db/pg-pool';
import {
  BindingRefusal,
  admitWrite,
  orgRevision,
  type WorkloadIdentity,
} from './logical-binding.service';

const PAIRING_TTL = '1 hour'; // mirrors gateway PAIRING_PENDING_TTL_MS and the legacy store
const PAIRING_MAX_PENDING = 3; // mirrors gateway PAIRING_PENDING_MAX

export interface ScopedPairingSelector {
  channelType: string;
  accountId: string;
  /** The `pairing` cutover revision from the v2 snapshot the caller read. */
  cutoverRevision: number;
}

export interface ScopedPairingRequest {
  requestId: string;
  senderId: string;
  codeHash: string;
  generation: number;
  meta: Record<string, unknown>;
  expiresAt: string;
}

export interface PairingReceipt {
  requestId: string;
  generation: number;
  senderId: string;
  approvedAt: string;
}

interface ChannelRow {
  id: string;
  tenant_id: string;
}

/** The one channel row this selector names on the binding, locked for the transaction. */
async function lockChannel(
  tx: postgres.TransactionSql,
  workload: WorkloadIdentity,
  selector: ScopedPairingSelector,
): Promise<ChannelRow> {
  const rows = await tx<ChannelRow[]>`
    select id, tenant_id from public.channels
    where gateway_id = ${workload.gatewayId} and type = ${selector.channelType}
      and account_id = ${selector.accountId}
    order by id for update`;
  if (rows.length === 0) throw new BindingRefusal('unknown-channel');
  if (rows.length > 1) throw new BindingRefusal('ambiguous-channel');
  const channel = rows[0];
  await admitWrite(tx, 'pairing', {
    orgId: channel.tenant_id,
    gatewayId: workload.gatewayId,
    cutoverRevision: selector.cutoverRevision,
  });
  // Adopt legacy rows of this channel's own org at their original expiry. A row whose
  // tenant differs from the channel's is never adopted, served or pruned here.
  await tx`
    update public.channel_pairing_requests
    set channel_id = ${channel.id}, expires_at = created_at + ${PAIRING_TTL}::interval
    where channel_id is null and tenant_id = ${channel.tenant_id}
      and gateway_id = ${workload.gatewayId} and channel_type = ${selector.channelType}
      and account_id = ${selector.accountId}`;
  // Scoped prune: this channel's expired requests only, after the scope is verified.
  await tx`
    delete from public.channel_pairing_requests
    where channel_id = ${channel.id} and expires_at <= now()`;
  return channel;
}

// A drizzle-wrapped client returns timestamps as strings, a bare one as Date: accept both.
const iso = (value: Date | string) => new Date(value).toISOString();

const toRequest = (r: {
  id: string;
  sender_id: string;
  code_hash: string;
  generation: string;
  meta: Record<string, unknown> | null;
  expires_at: Date | string;
}): ScopedPairingRequest => ({
  requestId: r.id,
  senderId: r.sender_id,
  codeHash: r.code_hash,
  generation: Number(r.generation),
  meta: r.meta ?? {},
  expiresAt: iso(r.expires_at),
});

/** Pending requests of one channel, with the org revision an approval must name. */
export async function listScopedPairing(
  workload: WorkloadIdentity,
  selector: ScopedPairingSelector,
): Promise<{ bindingRevision: number; requests: ScopedPairingRequest[] }> {
  return getPgClient().begin(async (tx) => {
    const channel = await lockChannel(tx, workload, selector);
    const rows = await tx<Parameters<typeof toRequest>[0][]>`
      select id, sender_id, code_hash, generation, meta, expires_at
      from public.channel_pairing_requests
      where channel_id = ${channel.id} order by created_at, id`;
    const bindingRevision = await orgRevision(tx, {
      orgId: channel.tenant_id,
      gatewayId: workload.gatewayId,
      cutoverRevision: selector.cutoverRevision,
    });
    return { bindingRevision, requests: rows.map(toRequest) };
  });
}

/**
 * Create a request, or refresh the sender's pending one with a new code at generation + 1.
 * The Gateway generated and hashed the code. `created` is false for a refresh and at the
 * per-account cap (the Gateway sends a pairing reply only on `created`).
 */
export async function recordScopedPairing(
  workload: WorkloadIdentity,
  selector: ScopedPairingSelector,
  input: { senderId: string; codeHash: string; meta?: Record<string, unknown> },
): Promise<{ created: boolean; requestId: string | null; generation: number | null }> {
  return getPgClient().begin(async (tx) => {
    const channel = await lockChannel(tx, workload, selector);
    const meta = JSON.stringify(input.meta ?? {});
    const [refreshed] = await tx<{ id: string; generation: string }[]>`
      update public.channel_pairing_requests
      set code_hash = ${input.codeHash}, generation = generation + 1, last_seen_at = now(),
        meta = ${meta}::jsonb
      where channel_id = ${channel.id} and sender_id = ${input.senderId}
      returning id, generation`;
    if (refreshed) {
      return { created: false, requestId: refreshed.id, generation: Number(refreshed.generation) };
    }
    const [{ pending }] = await tx<{ pending: number }[]>`
      select count(*)::int as pending from public.channel_pairing_requests
      where channel_id = ${channel.id}`;
    if (pending >= PAIRING_MAX_PENDING)
      return { created: false, requestId: null, generation: null };
    const [row] = await tx<{ id: string }[]>`
      insert into public.channel_pairing_requests (tenant_id, gateway_id, channel_type, account_id,
        sender_id, code_hash, meta, channel_id, generation, expires_at)
      values (${channel.tenant_id}, ${workload.gatewayId}, ${selector.channelType},
        ${selector.accountId}, ${input.senderId}, ${input.codeHash}, ${meta}::jsonb, ${channel.id},
        1, now() + ${PAIRING_TTL}::interval)
      returning id`;
    return { created: true, requestId: row.id, generation: 1 };
  });
}

const sameHash = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Approve one request generation. The Gateway verified the plaintext code against the hash it
 * sends as `codeHash`; the Hub checks that it is the hash of this generation.
 */
export async function approveScopedPairing(
  workload: WorkloadIdentity,
  selector: ScopedPairingSelector,
  input: { requestId: string; generation: number; codeHash: string; bindingRevision: number },
): Promise<{ replay: boolean; receipt: PairingReceipt }> {
  return getPgClient().begin(async (tx) => {
    const channel = await lockChannel(tx, workload, selector);
    const receiptOf = (r: { sender_id: string; approved_at: Date | string }) => ({
      requestId: input.requestId,
      generation: input.generation,
      senderId: r.sender_id,
      approvedAt: iso(r.approved_at),
    });
    const [existing] = await tx<
      { channel_id: string; sender_id: string; approved_at: Date | string }[]
    >`
      select channel_id, sender_id, approved_at from public.channel_pairing_receipts
      where request_id = ${input.requestId} and generation = ${input.generation}`;
    if (existing) {
      if (existing.channel_id !== channel.id) throw new BindingRefusal('unknown-request');
      return { replay: true, receipt: receiptOf(existing) };
    }
    // The revision row is taken `for update`: a binding change that commits first makes this
    // approval stale, and one that commits later waits for it.
    // shortcut: an org with no revision row yet (0) has nothing to lock; a first-ever channel
    // change racing this approval is not detected. Upgrade if revision 0 orgs are placed.
    const [rev] = await tx<{ revision: string }[]>`
      select revision from public.gateway_org_revision
      where gateway_id = ${workload.gatewayId} and org_id = ${channel.tenant_id} for update`;
    if (Number(rev?.revision ?? 0) !== input.bindingRevision) {
      throw new BindingRefusal('stale-binding');
    }
    const [request] = await tx<
      { sender_id: string; code_hash: string; generation: string; expires_at: Date | string }[]
    >`
      select sender_id, code_hash, generation, expires_at from public.channel_pairing_requests
      where id = ${input.requestId} and channel_id = ${channel.id} for update`;
    if (!request) throw new BindingRefusal('unknown-request');
    if (Number(request.generation) !== input.generation) throw new BindingRefusal('stale-request');
    if (new Date(request.expires_at).getTime() <= Date.now())
      throw new BindingRefusal('expired-request');
    if (!sameHash(request.code_hash, input.codeHash)) throw new BindingRefusal('code-mismatch');

    await tx`
      update public.channels
      set allow_from = case when ${request.sender_id} = any(allow_from) then allow_from
          else array_append(allow_from, ${request.sender_id}::text) end,
        updated_at = now()
      where id = ${channel.id}`;
    await tx`delete from public.channel_pairing_requests where id = ${input.requestId}`;
    const [receipt] = await tx<{ sender_id: string; approved_at: Date | string }[]>`
      insert into public.channel_pairing_receipts (request_id, generation, org_id, gateway_id,
        channel_id, sender_id, approved_by)
      values (${input.requestId}, ${input.generation}, ${channel.tenant_id}, ${workload.gatewayId},
        ${channel.id}, ${request.sender_id}, ${workload.workloadId})
      returning sender_id, approved_at`;
    return { replay: false, receipt: receiptOf(receipt) };
  });
}

/** Validated selector from a request body or query; 400 on a missing field. */
export function scopedPairingSelector(input: Record<string, unknown>): ScopedPairingSelector {
  const { channelType, accountId } = input;
  const cutoverRevision = Number(input.cutoverRevision);
  if (typeof channelType !== 'string' || !channelType) throw error(400, 'channelType required');
  if (typeof accountId !== 'string' || !accountId) throw error(400, 'accountId required');
  if (!Number.isSafeInteger(cutoverRevision) || cutoverRevision < 1)
    throw error(400, 'cutoverRevision required');
  return { channelType, accountId, cutoverRevision };
}

/** JSON result, or 409 { refused } for a scope or authority refusal. Nothing is written then. */
export async function withPairingRefusals(run: () => Promise<unknown>): Promise<Response> {
  try {
    return json(await run());
  } catch (caught) {
    if (caught instanceof BindingRefusal) return json({ refused: caught.code }, { status: 409 });
    throw caught;
  }
}

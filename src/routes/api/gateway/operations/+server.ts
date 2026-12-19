import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { checkRateLimit } from '$server/auth/rate-limit';
import { accountCustodyRoutesEnabled } from '$server/services/account-custody-switch';
import { guarded } from '$server/services/guarded-query';

/**
 * Gateway → hub: shared operation record (meta specs/204-gateway-replica-parity slice 3
 * step 3.6, item 7; migration 20261216150000). Auth = gateway server token, as for
 * /api/gateway/custody.
 *
 *   { action: 'record', plugin, accountId, generation, holder, opId, principal, state, result? }
 *     → { outcome: 'recorded' | 'exists' | 'fenced' | 'invalid', state, generation, result }
 *     `exists` returns the stored state: the caller must not send again.
 *   { action: 'take-over', plugin, accountId, generation, holder }
 *     → { queued: [{ opId, principal }] } (older dispatched/reserved rows become uncertain)
 *   { action: 'lookup', plugin, accountId, opId } → { state, generation, result } | { state: null }
 *     Any replica of the org answers a retry from the stored record.
 */
const PLUGINS = new Set(['whatsapp', 'telegram']);
const STATES = new Set(['queued', 'reserved', 'dispatched', 'settled', 'uncertain']);
const PRINCIPALS = new Set(['tenant', 'agent', 'schedule', 'webhook', 'hub']);
const OP_ID = /^[A-Za-z0-9._:-]{8,128}$/;

function holderOf(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const h = value as Record<string, unknown>;
  for (const key of ['node', 'task', 'container', 'nonce']) {
    const v = h[key];
    if (typeof v !== 'string' || !v || v.length > 200) return null;
  }
  return JSON.stringify({ node: h.node, task: h.task, container: h.container, nonce: h.nonce });
}

function principalOf(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.kind !== 'string' || !PRINCIPALS.has(p.kind)) return null;
  if (typeof p.id !== 'string' || !p.id || p.id.length > 200) return null;
  return JSON.stringify({ kind: p.kind, id: p.id });
}

/**
 * The provider outcome reference: message id and error code only, never message text, since
 * `lookup` serves it to every replica of the org (review 864-m3). Undefined = invalid.
 */
function resultOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) {
    if (
      (key !== 'messageId' && key !== 'errorCode') ||
      typeof v !== 'string' ||
      !v ||
      v.length > 200
    ) {
      return undefined;
    }
    out[key] = v;
  }
  return JSON.stringify(out);
}

const positive = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;

// Review R2-m1: every query of this route carries the holder tuple; a driver error must not
// reach handleError with it.
export const POST: RequestHandler = (event) => guarded('operations', () => handle(event));

async function handle({ locals, request }: Parameters<RequestHandler>[0]): Promise<Response> {
  if (!accountCustodyRoutesEnabled()) throw error(404, 'Not found');
  const serverId = locals.serverId;
  const orgId = locals.tenantCtx?.tenantId;
  if (!serverId || !orgId) throw error(401, 'Unauthorized');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = body?.action;
  const plugin = typeof body?.plugin === 'string' ? body.plugin : '';
  const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
  if (
    (action !== 'record' && action !== 'take-over' && action !== 'lookup') ||
    !PLUGINS.has(plugin) ||
    !accountId ||
    accountId.length > 200
  ) {
    throw error(400, 'action, plugin and accountId are required');
  }
  if (!checkRateLimit(`operations:${serverId}`, 1200, 60_000)) {
    throw error(429, 'Too many requests');
  }

  const db = getCoreDb();
  const gateways = await db.execute<{ org_id: string | null; channel: string }>(sql`
    select org_id, channel from gateway
    where legacy_server_id = ${serverId} or id::text = ${serverId} limit 2
  `);
  if (gateways.length !== 1 || gateways[0].org_id !== orgId) throw error(401, 'Unauthorized');
  const environment = gateways[0].channel === 'dev' ? 'dev' : 'prd';

  if (action === 'lookup') {
    const opId = typeof body?.opId === 'string' ? body.opId : '';
    if (!OP_ID.test(opId)) throw error(400, 'opId is required');
    const rows = await db.execute<{
      state: string;
      generation: string | number;
      outcome: unknown;
    }>(sql`
      select state, generation, outcome from account_operations
       where org_id = ${orgId}::uuid and plugin = ${plugin} and account_id = ${accountId}
         and environment = ${environment} and op_id = ${opId}
    `);
    const row = rows[0];
    return json(
      row
        ? { state: row.state, generation: Number(row.generation), result: row.outcome ?? null }
        : { state: null },
    );
  }

  const generation = positive(body?.generation);
  const holder = holderOf(body?.holder);
  if (generation === null || !holder) throw error(400, 'generation and holder are required');

  if (action === 'take-over') {
    const rows = await db.execute<{ op_id: string; principal: unknown }>(sql`
      select op_id, principal from account_operations_take_over(
        ${orgId}::uuid, ${plugin}, ${accountId}, ${environment}, ${holder}::text::jsonb,
        ${generation}::bigint)
    `);
    return json({ queued: rows.map((r) => ({ opId: r.op_id, principal: r.principal })) });
  }

  const opId = typeof body?.opId === 'string' ? body.opId : '';
  const principal = principalOf(body?.principal);
  const state = typeof body?.state === 'string' ? body.state : '';
  const result = resultOf(body?.result);
  if (!OP_ID.test(opId) || !principal || !STATES.has(state) || result === undefined) {
    throw error(400, 'opId, principal and state are required');
  }
  const rows = await db.execute<{
    outcome: string;
    state: string | null;
    generation: string | number | null;
    result: unknown;
  }>(sql`
    select outcome, state, generation, result from account_operation_record(
      ${orgId}::uuid, ${plugin}, ${accountId}, ${environment}, ${holder}::text::jsonb,
      ${generation}::bigint, ${opId}, ${principal}::text::jsonb, ${state},
      ${result}::text::jsonb)
  `);
  const row = rows[0];
  return json({
    outcome: row?.outcome ?? 'invalid',
    state: row?.state ?? null,
    generation: row?.generation == null ? null : Number(row.generation),
    result: row?.result ?? null,
  });
}

import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { checkRateLimit } from '$server/auth/rate-limit';
import { upsertNotification } from '$server/services/inbox/inbox.service';

/**
 * Gateway → hub: WhatsApp closed one account with 401 (logged out) or 440 (replaced).
 * Slice S4 of meta proposal 2026-12-02-whatsapp-stop-unrequested-relinks: every
 * forced logout reaches the inbox of whoever can configure channels, with the facts
 * the gateway saw (close payload, uptime, image, last credential save, siblings).
 * Auth = the gateway server token + x-minion-server-id, as for /claim and /member.
 *
 *   { record: { accountId, number, code, at, ... }, message } → { notificationId }
 */
const MAX_RECORD_BYTES = 16_000;

export const POST: RequestHandler = async ({ locals, request }) => {
  const serverId = locals.serverId;
  const orgId = locals.tenantCtx?.tenantId;
  if (!serverId || !orgId) throw error(401, 'Unauthorized');

  const body = (await request.json().catch(() => null)) as {
    record?: Record<string, unknown>;
    message?: unknown;
  } | null;
  const record = body?.record;
  const accountId = typeof record?.accountId === 'string' ? record.accountId.trim() : '';
  const code = record?.code === 401 || record?.code === 440 ? record.code : null;
  const at =
    typeof record?.at === 'string' && !Number.isNaN(Date.parse(record.at)) ? record.at : '';
  if (!record || !accountId || !code || !at || JSON.stringify(record).length > MAX_RECORD_BYTES) {
    throw error(400, 'record with accountId, code (401|440) and at is required');
  }
  // The gateway sends the number already masked (…123); keep only that shape.
  const number =
    typeof record.number === 'string' && /^…\d{1,4}$/.test(record.number) ? record.number : '';
  // Paired accounts are keyed by their phone number: never put one in the title in full.
  const label = number || (/^\+?\d{6,}$/.test(accountId) ? `…${accountId.slice(-3)}` : accountId);
  const message = typeof body?.message === 'string' ? body.message.slice(0, 4000) : '';
  if (!checkRateLimit(`wa-logout-alert:${serverId}`, 30, 60_000))
    throw error(429, 'Too many requests');

  const db = getCoreDb();
  const gateways = await db.execute<{ id: string; org_id: string | null; name: string | null }>(sql`
    select id, org_id, name from gateway
    where legacy_server_id = ${serverId} or id::text = ${serverId} limit 2
  `);
  if (gateways.length !== 1 || gateways[0].org_id !== orgId) throw error(401, 'Unauthorized');
  const gateway = gateways[0];

  // The account's own org when the hub knows the channel, else the gateway's org.
  const channel = await db.execute<{ tenant_id: string }>(sql`
    select tenant_id from channels
    where type = 'whatsapp' and gateway_id = ${gateway.id}::uuid and account_id = ${accountId}
    limit 1
  `);
  const targetOrg = channel[0]?.tenant_id ?? orgId;

  // One alert per account and code per hour, even if the gateway retries.
  const hour = at.slice(0, 13);
  // shortcut: fixed Spanish strings, no per-viewer locale (same as the inbox rules).
  const id = await upsertNotification(
    { db, tenantId: targetOrg },
    {
      scope: 'role',
      orgId: targetOrg,
      // Canonical key: readers hold canonical capabilities, never the legacy alias channels:configure.
      capability: 'channels:manage',
      kind: 'channel.whatsapp_logged_out',
      severity: 'critical',
      title: `WhatsApp ${label} se desconectó (${code}) · volver a vincular`,
      body: message || null,
      href: '/settings?s=comms',
      subjectType: 'whatsapp_account',
      subjectId: `${gateway.id}:${accountId}`,
      dedupeKey: `wa-logout:${gateway.id}:${accountId}:${code}:${hour}`,
      data: { gateway: gateway.name, record },
    },
  );
  return json({ notificationId: id });
};

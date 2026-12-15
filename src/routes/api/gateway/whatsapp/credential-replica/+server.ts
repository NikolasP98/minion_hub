import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { checkRateLimit } from '$server/auth/rate-limit';
import { accountCustodyRoutesEnabled } from '$server/services/account-custody-switch';

/**
 * Gateway → hub: encrypted WhatsApp credential replica (meta specs/204-gateway-replica-parity
 * slice 3 step 3.2; proposal 0c items 1-3). The Hub stores and returns ciphertext only; it
 * never sees a data key. Every action requires the caller to be the current custody holder at
 * the stated generation (migration 20261216130000). Auth = gateway server token, as for
 * /api/gateway/custody.
 *
 *   { action: 'append', accountId, slot, generation, holder, entries: [{ seq, kind, keyVersion, nonce, ciphertext }] }
 *     → { outcome: 'ok' | 'gap' | 'conflict' | 'fenced' | 'invalid', ackedSeq }
 *   { action: 'put-key', accountId, slot, generation, holder, keyVersion, wrappedKey } → { outcome }
 *   { action: 'restore', accountId, slot, generation, holder }
 *     → { outcome: 'ok' | 'none' | 'fenced', sourceGeneration, ackedSeq, finalSeq, entries, keys }
 *
 * `nonce`, `ciphertext` and `wrappedKey` are base64.
 */
// Vercel refuses function requests over 4.5 MB before the route runs (review 861-m3).
const MAX_BODY_BYTES = 4_500_000;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
// Base64 lengths of the table checks: nonce 12 bytes, ciphertext 17 B..3 MiB, key 40..512 B.
const NONCE_CHARS = 16;
// TODO(handoff): the Gateway uploader (gw #429) must split a snapshot over 3 MiB across
// entries or refuse it; it gets a 400 today. Ledger: meta proposals/2026-12-15-spec204-slice3-custody-open-items.md.
const CIPHER_CHARS = [24, 4_194_304] as const;
const KEY_CHARS = [56, 684] as const;

/** Strict base64 of a bounded length, so `decode(…, 'base64')` never raises (review 861-m2). */
const isB64 = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' &&
  value.length >= min &&
  value.length <= max &&
  value.length % 4 === 0 &&
  B64.test(value);

/**
 * Runs a query without letting the driver error escape: drizzle's error carries the SQL
 * parameters (holder nonce, ciphertext, wrapped keys), and handleError would log them
 * (review 861-m2). Data and constraint errors are the caller's fault (400); anything else
 * logs only its SQLSTATE.
 */
async function guarded<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (cause) {
    const c = cause as { code?: unknown; cause?: { code?: unknown } };
    const code = String(c?.cause?.code ?? c?.code ?? '');
    if (/^2[23]/.test(code)) throw error(400, 'rejected');
    console.error('[credential-replica] query failed', code || 'unknown');
    throw error(503, 'Unavailable');
  }
}

function holderOf(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const h = value as Record<string, unknown>;
  for (const key of ['node', 'task', 'container', 'nonce']) {
    if (typeof h[key] !== 'string' || !(h[key] as string) || (h[key] as string).length > 200)
      return null;
  }
  return JSON.stringify({ node: h.node, task: h.task, container: h.container, nonce: h.nonce });
}

const positive = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;

function entriesOf(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 500) return null;
  const out: Array<Record<string, unknown>> = [];
  for (const raw of value) {
    const e = raw as Record<string, unknown>;
    const seq = positive(e?.seq);
    const keyVersion = positive(e?.keyVersion);
    if (
      seq === null ||
      keyVersion === null ||
      (e.kind !== 'snapshot' && e.kind !== 'delta') ||
      !isB64(e.nonce, NONCE_CHARS, NONCE_CHARS) ||
      !isB64(e.ciphertext, CIPHER_CHARS[0], CIPHER_CHARS[1])
    ) {
      return null;
    }
    out.push({ seq, kind: e.kind, keyVersion, nonce: e.nonce, ciphertext: e.ciphertext });
  }
  return out;
}

export const POST: RequestHandler = async ({ locals, request }) => {
  if (!accountCustodyRoutesEnabled()) throw error(404, 'Not found');
  const serverId = locals.serverId;
  const orgId = locals.tenantCtx?.tenantId;
  if (!serverId || !orgId) throw error(401, 'Unauthorized');
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
    throw error(413, 'Too large');
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = body?.action;
  const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
  const slot = typeof body?.slot === 'string' ? body.slot : '';
  const generation = positive(body?.generation);
  const holder = holderOf(body?.holder);
  if (
    (action !== 'append' && action !== 'put-key' && action !== 'restore') ||
    !accountId ||
    accountId.length > 200 ||
    !/^[0-9a-f]{64}$/.test(slot) ||
    generation === null ||
    !holder
  ) {
    throw error(400, 'action, accountId, slot, generation and holder are required');
  }
  if (!checkRateLimit(`wa-cred:${serverId}`, 600, 60_000)) throw error(429, 'Too many requests');

  const db = getCoreDb();
  const gateways = await db.execute<{ org_id: string | null; channel: string }>(sql`
    select org_id, channel from gateway
    where legacy_server_id = ${serverId} or id::text = ${serverId} limit 2
  `);
  if (gateways.length !== 1 || gateways[0].org_id !== orgId) throw error(401, 'Unauthorized');
  const environment = gateways[0].channel === 'dev' ? 'dev' : 'prd';

  if (action === 'append') {
    const entries = entriesOf(body?.entries);
    if (!entries) throw error(400, 'entries are invalid');
    const rows = await guarded(
      db.execute<{ outcome: string; acked_seq: string | number | null }>(sql`
        select outcome, acked_seq from whatsapp_credential_append(
          ${orgId}::uuid, ${accountId}, ${environment}, ${slot}, ${holder}::text::jsonb,
          ${generation}::bigint, ${JSON.stringify(entries)}::text::jsonb)
      `),
    );
    const row = rows[0];
    return json({
      outcome: row?.outcome ?? 'invalid',
      ackedSeq: row?.acked_seq == null ? null : Number(row.acked_seq),
    });
  }

  if (action === 'put-key') {
    const keyVersion = positive(body?.keyVersion);
    const wrapped = body?.wrappedKey;
    if (keyVersion === null || !isB64(wrapped, KEY_CHARS[0], KEY_CHARS[1])) {
      throw error(400, 'keyVersion and wrappedKey are required');
    }
    const rows = await guarded(
      db.execute<{ outcome: string }>(sql`
        select outcome from whatsapp_credential_put_key(
          ${orgId}::uuid, ${accountId}, ${environment}, ${slot}, ${holder}::text::jsonb,
          ${generation}::bigint, ${keyVersion}::int, decode(${wrapped}, 'base64'))
      `),
    );
    return json({ outcome: rows[0]?.outcome ?? 'fenced' });
  }

  const sources = await guarded(
    db.execute<{
      outcome: string;
      source_generation: string | number | null;
      acked_seq: string | number | null;
      final_seq: string | number | null;
    }>(sql`
    select * from whatsapp_credential_restore_source(
      ${orgId}::uuid, ${accountId}, ${environment}, ${slot}, ${holder}::text::jsonb,
      ${generation}::bigint)
  `),
  );
  const source = sources[0];
  if (source?.outcome !== 'ok' || source.source_generation == null) {
    return json({ outcome: source?.outcome ?? 'fenced' });
  }
  const entries = await db.execute<{
    seq: string | number;
    kind: string;
    key_version: number;
    nonce: string;
    ciphertext: string;
  }>(sql`
    select seq, kind, key_version, encode(nonce, 'base64') as nonce,
           encode(ciphertext, 'base64') as ciphertext
      from whatsapp_credential_replica
     where org_id = ${orgId}::uuid and slot = ${slot}
       and generation = ${source.source_generation}::bigint
       and seq <= ${source.acked_seq}::bigint
     order by seq
  `);
  const keys = await db.execute<{ key_version: number; wrapped_key: string }>(sql`
    select key_version, encode(wrapped_key, 'base64') as wrapped_key
      from whatsapp_credential_keys where org_id = ${orgId}::uuid and slot = ${slot}
     order by key_version
  `);
  return json({
    outcome: 'ok',
    sourceGeneration: Number(source.source_generation),
    ackedSeq: Number(source.acked_seq),
    finalSeq: source.final_seq == null ? null : Number(source.final_seq),
    entries: entries.map((e) => ({
      seq: Number(e.seq),
      kind: e.kind,
      keyVersion: e.key_version,
      nonce: e.nonce.replace(/\n/g, ''),
      ciphertext: e.ciphertext.replace(/\n/g, ''),
    })),
    keys: keys.map((k) => ({
      keyVersion: k.key_version,
      wrappedKey: k.wrapped_key.replace(/\n/g, ''),
    })),
  });
};

import { getDevGatewayCredentialsById } from './gateway.pg.service';
/**
 * Channel DB-sourcing (#3). Two directions:
 *  - importGatewayChannels: gateway `config.get` -> upsert `channels` + `channel_bindings`
 *    so the DB becomes a real registry of the gateway's accounts (keyed by account_id).
 *  - (write-back lives in the reconciler; this file owns the gw->DB import + the pure
 *    translation both directions share).
 *
 * See specs/2026-06-19-linked-channels-config-restructure.md.
 */
import { and, eq, sql } from 'drizzle-orm';
import { channels, channelBindings } from '@minion-stack/db/pg';
import { newId } from '$server/db/utils';
import { withOrgCore } from '$server/db/with-org-core';
import { getCoreDb } from '$server/db/pg-client';
import { gatewayCall, gatewayCallToInstance, type OrgGatewayRpc } from '$lib/server/gateway-rpc';
import { unwrapConfigSnapshot, reconcileOrgConfigSafe } from './org-config-sync.service';
import type { ServerCtx } from '$server/auth/core-ctx';

import {
  CHANNEL_TYPES,
  gatewayConfigToChannelRows,
  type BindingRow,
  type ChannelRow,
  type GatewayConfig,
} from './channel-projection';

export { gatewayConfigToChannelRows, type BindingRow, type ChannelRow };

/** Upsert one org's resolved channel rows (+ replace their bindings). Shared by the
 *  acting-org import (RLS tx) and the all-orgs backfill (RLS-bypass getCoreDb). The
 *  caller supplies the db/tx and the org id; tenant_id is written explicitly so the
 *  cross-org backfill can write rows for an org other than the connection's. */
async function writeChannelRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  tenantId: string,
  gatewayId: string,
  rows: Array<{ channel: ChannelRow; bindings: BindingRow[] }>,
): Promise<void> {
  for (const { channel, bindings: bRows } of rows) {
    const [upserted] = await tx
      .insert(channels)
      .values({
        id: newId(),
        tenantId,
        gatewayId,
        type: channel.type,
        accountId: channel.accountId,
        label: channel.label,
        status: channel.status,
        enabled: channel.enabled,
        replies: channel.replies,
        allowFrom: channel.allowFrom,
        groupAllowFrom: channel.groupAllowFrom,
        requireMention: channel.requireMention,
        authRef: channel.authRef,
        settings: channel.settings,
      })
      .onConflictDoUpdate({
        target: [channels.tenantId, channels.gatewayId, channels.type, channels.accountId],
        set: {
          label: channel.label,
          status: channel.status,
          enabled: channel.enabled,
          replies: channel.replies,
          allowFrom: channel.allowFrom,
          groupAllowFrom: channel.groupAllowFrom,
          requireMention: channel.requireMention,
          authRef: channel.authRef,
          // Merge, never replace: hub-owned keys (settings.memberAgents, spec 032) aren't in
          // the gateway's settings projection, so a plain replace would switch member mode off.
          settings: sql`coalesce(${channels.settings}, '{}'::jsonb) || excluded.settings`,
          updatedAt: new Date(),
        },
      })
      .returning({ id: channels.id });

    // Replace this channel's bindings (per-channel via FK → clear + reinsert).
    if (upserted) {
      await tx.delete(channelBindings).where(eq(channelBindings.channelId, upserted.id));
      if (bRows.length > 0) {
        await tx.insert(channelBindings).values(
          bRows.map((b) => ({
            tenantId,
            channelId: upserted.id,
            matchKind: b.matchKind,
            matchPeer: b.matchPeer,
            agentId: b.agentId,
          })),
        );
      }
    }
  }
}

/**
 * Import the gateway's accounts for the acting org into the DB (idempotent upsert on
 * (tenant_id, gateway_id, type, account_id)). Returns the number of channels synced.
 */
export async function importGatewayChannels(
  ctx: ServerCtx,
  call: OrgGatewayRpc['call'],
): Promise<{ imported: number }> {
  const snap = await call<{ config?: GatewayConfig } & GatewayConfig>(
    'config.get',
    {},
    { timeoutMs: 5000 },
  );
  const config = unwrapConfigSnapshot<GatewayConfig>(snap);
  const rows = gatewayConfigToChannelRows(config, ctx.tenantId);

  await withOrgCore(ctx, (tx) => writeChannelRows(tx, ctx.tenantId, ctx.gatewayId, rows));

  // Org→account ownership just changed in the DB — push it to the gateway now
  // instead of waiting for the hourly tick (matters for multi-tenant isolation).
  await reconcileOrgConfigSafe(ctx.gatewayId);

  return { imported: rows.length };
}

/** Collect every org id referenced by any account in channels.accountOrgs. */
function allOrgIds(config: GatewayConfig): string[] {
  const orgs = new Set<string>();
  const accountOrgs = config.channels?.accountOrgs ?? {};
  for (const type of CHANNEL_TYPES) {
    for (const list of Object.values(accountOrgs[type] ?? {})) {
      for (const o of list ?? []) orgs.add(o);
    }
  }
  return [...orgs];
}

/**
 * All-orgs backfill (consensus M4): import EVERY org's accounts on a gateway into the
 * DB in one pass, not just the acting org. Reads the gateway config once (system creds
 * — `config.get` returns the whole file regardless of caller; org filtering happens in
 * `gatewayConfigToChannelRows`), then writes each org's rows via `getCoreDb`
 * (RLS-bypass, cross-org). DB-only — does NOT mirror-push to gateway.json. Idempotent.
 */
export async function backfillAllGatewayChannels(
  gatewayId: string,
): Promise<{ orgs: number; imported: number; byOrg: Record<string, number> }> {
  const creds = await getDevGatewayCredentialsById(gatewayId);
  const call: OrgGatewayRpc['call'] = creds
    ? (method, params, opts) => gatewayCallToInstance(creds.url, creds.token, method, params, opts)
    : (method, params, opts) => gatewayCall(method, params, { ...opts, channel: 'prd' });
  const snap = await call<{ config?: GatewayConfig } & GatewayConfig>(
    'config.get',
    {},
    { timeoutMs: 5000 },
  );
  const config = unwrapConfigSnapshot<GatewayConfig>(snap);
  const db = getCoreDb();
  const byOrg: Record<string, number> = {};
  let imported = 0;
  for (const org of allOrgIds(config)) {
    const rows = gatewayConfigToChannelRows(config, org);
    await writeChannelRows(db, org, gatewayId, rows);
    byOrg[org] = rows.length;
    imported += rows.length;
  }
  return { orgs: Object.keys(byOrg).length, imported, byOrg };
}

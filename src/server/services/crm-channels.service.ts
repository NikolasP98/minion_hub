/**
 * Live channel-account catalog for the CRM, sourced from the gateway's
 * `channels.status` RPC (the SAME canonical data the flow editor reads). The
 * CRM previously discovered accounts ONLY from the message ledger, so a
 * freshly-linked account with no inbound traffic was invisible and accounts
 * showed a raw id / "Default account" instead of their configured name. This
 * bridges the gateway truth into the account manager.
 *
 * Even an org-assigned gateway may be physically shared. The RPC uses operator
 * credentials, so the Hub must filter the accounts by their explicit org tags
 * before returning them to an organization.
 */
import { and, eq, sql } from 'drizzle-orm';
import { channels } from '@minion-stack/db/pg';
import { cached, keys } from '@minion-stack/cache';
import { resolveOrgGatewayRpc, type OrgGatewayRpc } from '$lib/server/gateway-rpc';
import { offChannels } from '$lib/plugins/channel-plugin';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import type { GatewayChannel } from './gateway.pg.service';
import { isDevCopySlot } from './whatsapp-dev-copy.service';
import { resolveOrgPluginState } from './plugin-org.service';
import {
  getAccountScope,
  type AccountScope,
  type ChannelCatalog,
  type CatalogAccount,
} from './crm-contacts.service';

interface RawAccountSnapshot {
  accountId?: string;
  name?: string | null;
  self?: { e164?: string | null; jid?: string | null } | null;
  enabled?: boolean | null;
  /** WhatsApp-style channels report whether the number is paired. */
  linked?: boolean | null;
  /** Org tags from `channels.accountOrgs` (present only on scoped accounts). */
  orgIds?: string[];
}

export function orgVisible(
  resourceOrgIds: string[] | undefined,
  clientOrgId: string | undefined,
): boolean {
  if (!clientOrgId) return true;
  return Array.isArray(resourceOrgIds) && resourceOrgIds.includes(clientOrgId);
}

type OrgChannelCatalog = ChannelCatalog & { untaggedAccountCount: number };

/** Also used by reminder egress, which must check the sender on its exact send target. */
export async function readOrgChannelCatalog(
  orgId: string,
  call: OrgGatewayRpc['call'],
): Promise<OrgChannelCatalog> {
  const res = await call<{
    channelAccounts?: Record<string, RawAccountSnapshot[]>;
    channelDefaultAccountId?: Record<string, string>;
  }>('channels.status', {}, { timeoutMs: 2500 });
  const accounts: CatalogAccount[] = [];
  const defaults: Record<string, string> = {};
  let untaggedAccountCount = 0;
  for (const [channel, list] of Object.entries(res?.channelAccounts ?? {})) {
    for (const a of list ?? []) {
      if (typeof a?.accountId !== 'string' || !a.accountId) continue;
      if (!orgVisible(a.orgIds, orgId)) {
        if (!Array.isArray(a.orgIds) || !a.orgIds.length) untaggedAccountCount += 1;
        continue;
      }
      accounts.push({
        channel,
        accountId: a.accountId,
        name: a.name?.trim() || null,
        phone: a.self?.e164 ?? a.self?.jid ?? null,
        enabled: a.enabled !== false,
        linked: typeof a.linked === 'boolean' ? a.linked : null,
      });
      if (a.accountId === res.channelDefaultAccountId?.[channel]) defaults[channel] = a.accountId;
    }
  }
  return { accounts, defaults, untaggedAccountCount };
}

/**
 * Fetch the org-visible channel-account catalog from the gateway. Best-effort:
 * returns `null` if the gateway is unreachable / lacks `channels.status`, so the
 * account manager cleanly degrades to the ledger-only view.
 */
export async function getChannelCatalog(
  ctx: CoreCtx,
  channel?: GatewayChannel,
): Promise<OrgChannelCatalog | null> {
  try {
    const gateway = await resolveOrgGatewayRpc(ctx.tenantId, channel);
    return await readOrgChannelCatalog(ctx.tenantId, gateway.call);
  } catch {
    return null;
  }
}

/**
 * The account manager's full view enriched with the LIVE gateway catalog —
 * canonical names + never-messaged accounts. Use this from loaders/routes; the
 * pure {@link getAccountScope} stays gateway-free (and unit-testable).
 */
export async function getAccountScopeLive(ctx: CoreCtx): Promise<AccountScope> {
  const { target, off } = await resolveOrgPluginState(ctx);
  let catalog: OrgChannelCatalog | null = null;
  if (target) {
    try {
      const gateway = await resolveOrgGatewayRpc(ctx.tenantId);
      if (gateway.gatewayId === target.gatewayId) {
        catalog = await readOrgChannelCatalog(ctx.tenantId, gateway.call);
      }
    } catch {
      // The saved CRM scope and ledger remain available without the gateway.
    }
  }
  const scope = await getAccountScope(ctx, catalog);
  const hidden = new Set(offChannels(off));
  return {
    ...scope,
    added: scope.added.filter((account) => !hidden.has(account.channel)),
    available: scope.available.filter((account) => !hidden.has(account.channel)),
  };
}

/** `…` plus the last three digits; an ID with fewer than three digits has no mask (spec 168 FR-04). */
export function maskAccountId(accountId: string): string {
  const digits = accountId.replace(/\D/g, '');
  return digits.length >= 3 ? `…${digits.slice(-3)}` : '';
}

/** One WhatsApp account the caller may see on the page (spec 168 FR-03, contract 1). */
export interface WhatsAppAccount {
  accountId: string;
  label: string;
  masked: string;
  /** Only the caller's own personal accounts are ever listed. */
  personal: boolean;
  receiveOnly: boolean;
  linked: boolean | null;
  sendable: boolean;
}

export interface UsableWhatsAppAccounts {
  catalog: 'ok' | 'unavailable';
  accounts: WhatsAppAccount[];
}

interface ChannelRow {
  accountId: string | null;
  label: string | null;
  replies: string | null;
  ownerProfileId: string | null;
}

/** Marks a catalog failure so the cached loader rethrows it uncached. */
class CatalogUnavailable extends Error {}

const digitsOf = (id: string) => id.replace(/\D/g, '');

/** Exact account ID first; digits only for catalog IDs of 8 to 15 digits (FR-03 step 2). */
function matchRow(accountId: string, rows: ChannelRow[]): ChannelRow | null {
  const exact = rows.find((r) => r.accountId === accountId);
  if (exact) return exact;
  const digits = digitsOf(accountId);
  if (digits.length < 8 || digits.length > 15) return null;
  return rows.find((r) => r.accountId != null && digitsOf(r.accountId) === digits) ?? null;
}

async function readWhatsAppChannelRows(ctx: CoreCtx, gatewayId: string): Promise<ChannelRow[]> {
  return withOrgCore(ctx, (tx) =>
    tx
      .select({
        accountId: channels.accountId,
        label: channels.label,
        replies: channels.replies,
        // Raw column: not in the vendored @minion-stack/db types (see org-config-sync).
        ownerProfileId: sql<string | null>`owner_profile_id::text`,
      })
      .from(channels)
      .where(
        and(
          eq(channels.tenantId, ctx.tenantId),
          eq(channels.gatewayId, gatewayId),
          eq(channels.type, 'whatsapp'),
        ),
      ),
  );
}

/** Personal rows are usable, and listed, only for their owner. */
const visibleTo = (row: ChannelRow | null, profileId: string | undefined) =>
  !row?.ownerProfileId || row.ownerProfileId === profileId;

/**
 * The WhatsApp accounts this person may see and send from on the page's gateway
 * (spec 168 FR-03). Cached 30 s per (organisation, gateway, profile), with no bypass, so
 * inside the TTL the gateway is not asked at all. There is no stale-on-error path (no
 * `swr`): after the TTL a catalog failure is never cached and falls back to the Hub's
 * `channels` rows, none sendable, so a page send then answers 503.
 */
export async function usableWhatsAppAccounts(
  ctx: CoreCtx,
  gateway: OrgGatewayRpc,
): Promise<UsableWhatsAppAccounts> {
  const load = async (): Promise<UsableWhatsAppAccounts> => {
    const rows = await readWhatsAppChannelRows(ctx, gateway.gatewayId);
    let catalog: OrgChannelCatalog;
    try {
      catalog = await readOrgChannelCatalog(ctx.tenantId, gateway.call);
    } catch (cause) {
      throw new CatalogUnavailable('catalog unavailable', { cause });
    }
    const accounts: WhatsAppAccount[] = [];
    for (const a of catalog.accounts) {
      if (a.channel !== 'whatsapp' || isDevCopySlot(a.accountId)) continue;
      const row = matchRow(a.accountId, rows);
      if (!visibleTo(row, ctx.profileId)) continue;
      accounts.push({
        accountId: a.accountId,
        label: row?.label?.trim() || a.name || 'WhatsApp',
        masked: maskAccountId(a.accountId),
        personal: Boolean(row?.ownerProfileId),
        receiveOnly: row?.replies === 'none',
        linked: a.linked ?? null,
        sendable: a.enabled && a.linked !== false,
      });
    }
    return { catalog: 'ok', accounts };
  };
  try {
    return await cached(
      keys.hub('wa-accounts', {
        t: ctx.tenantId,
        d: { g: gateway.gatewayId, p: ctx.profileId ?? '' },
      }),
      // TTL only: an ingest must not drop it, or every live refresh re-reads the gateway.
      // TODO(handoff): a link/unlink shows on the page up to 30 s late (no tag busts this entry).
      // Pointer: minion-meta proposals/2026-12-10-whatsapp-page-s1-open-ends.md.
      { ttl: '30s' },
      load,
    );
  } catch (err) {
    if (!(err instanceof CatalogUnavailable)) throw err;
    const rows = await readWhatsAppChannelRows(ctx, gateway.gatewayId);
    return {
      catalog: 'unavailable',
      accounts: rows
        .filter((r): r is ChannelRow & { accountId: string } => Boolean(r.accountId))
        .filter((r) => !isDevCopySlot(r.accountId) && visibleTo(r, ctx.profileId))
        .map((r) => ({
          accountId: r.accountId,
          label: r.label?.trim() || 'WhatsApp',
          masked: maskAccountId(r.accountId),
          personal: Boolean(r.ownerProfileId),
          receiveOnly: r.replies === 'none',
          linked: null,
          sendable: false,
        })),
    };
  }
}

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
import { resolveOrgGatewayRpc, type OrgGatewayRpc } from '$lib/server/gateway-rpc';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { GatewayChannel } from './gateway.pg.service';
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
  const catalog = await getChannelCatalog(ctx);
  return getAccountScope(ctx, catalog);
}

/**
 * Pure channel translation shared by the Hub importer, the gateway hydration route and
 * the spec 204 shadow job. No I/O and no imports: the shadow job proves its isolation by
 * importing only this module (src/server/ops/spec204-shadow/contract.test.ts).
 *
 * Moved verbatim from channel-sync.service.ts (gateway config -> rows) and
 * channel-publish.service.ts (rows -> resolved projection); both re-export it.
 */
export type ChannelType = 'whatsapp' | 'telegram' | 'discord';
export const CHANNEL_TYPES: ChannelType[] = ['whatsapp', 'telegram', 'discord'];

export interface GatewayAccount {
  name?: string;
  enabled?: boolean;
  dmPolicy?: string;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  groups?: Record<string, { requireMention?: boolean }>;
  // Transport knobs + secrets live here too; read ONLY via the SETTINGS_KEYS pick.
  [key: string]: unknown;
}
/** Root channel-type config = the per-account shape plus the `accounts` map. */
export type GatewayChannelTypeConfig = GatewayAccount & {
  accounts?: Record<string, GatewayAccount>;
};
export interface GatewayBinding {
  agentId?: string | null;
  match?: { channel?: string; accountId?: string; peer?: { kind?: string; id?: string } };
}
export interface GatewayConfig {
  channels?: Record<string, GatewayChannelTypeConfig> & {
    accountOrgs?: Record<string, Record<string, string[]>>;
  };
  bindings?: GatewayBinding[];
}

/**
 * Per-account transport knobs the gateway reads per-message (the spec's "B" set +
 * audit-surfaced extras). STRICT allowlist: settings is built by PICKING these keys,
 * never by spreading the account — so `botToken`/`token`/`accessToken`/`authDir` can
 * never leak into the DB/Valkey (consensus M2). A key absent on a type is just omitted.
 */
const SETTINGS_KEYS = [
  // whatsapp
  'debounceMs',
  'sendReadReceipts',
  'selfChatMode',
  'mediaMaxMb',
  'messagePrefix',
  'textChunkLimit',
  'chunkMode',
  'blockStreaming',
  'ackReaction',
  // telegram
  'block',
  'allowed',
  'blockEmojiReactions',
] as const;

/** Pick the allowlisted transport knobs from a resolved account (never the secrets). */
function extractSettings(merged: GatewayAccount): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of SETTINGS_KEYS) {
    if (merged[k] !== undefined) out[k] = merged[k];
  }
  return out;
}

export interface ChannelRow {
  type: ChannelType;
  accountId: string;
  label: string;
  enabled: boolean;
  replies: 'none' | 'bound';
  allowFrom: string[];
  groupAllowFrom: string[];
  requireMention: boolean;
  status: 'active' | 'inactive';
  /** Explicit creds pointer (whatsapp: `whatsapp/<accountId>`; else null). Never creds. */
  authRef: string | null;
  /** Allowlisted transport knobs (resolved). */
  settings: Record<string, unknown>;
}
export interface BindingRow {
  matchKind: 'catchall' | 'dm_peer' | 'group';
  matchPeer: string | null;
  agentId: string | null;
}

/**
 * Pure translation: gateway config -> the channel rows + per-account bindings for a
 * single org. Only accounts mapped to `tenantId` via channels.accountOrgs are returned
 * (the gateway is multi-tenant; each org owns a subset of accounts).
 */
export function gatewayConfigToChannelRows(
  config: GatewayConfig,
  tenantId: string,
): Array<{ channel: ChannelRow; bindings: BindingRow[] }> {
  const out: Array<{ channel: ChannelRow; bindings: BindingRow[] }> = [];
  const accountOrgs = config.channels?.accountOrgs ?? {};
  const bindings = config.bindings ?? [];

  for (const type of CHANNEL_TYPES) {
    const typeCfg = config.channels?.[type];
    const accounts = typeCfg?.accounts ?? {};
    // Root channel-type defaults the gateway resolvers fall through to
    // (resolveWhatsAppAccount: `acc.X ?? root.X`; mergeTelegramAccountConfig:
    // `{...root, ...acc}`). Both reduce to this shallow merge for the fields below.
    const { accounts: _drop, ...rootDefaults } = typeCfg ?? {};
    for (const [accountId, acc] of Object.entries(accounts)) {
      const orgIds = accountOrgs[type]?.[accountId] ?? [];
      if (!orgIds.includes(tenantId)) {
        continue; // not this org's account
      }
      // ★ Resolve, don't read raw (consensus C1): merge root-level defaults so an
      // account relying on `channels.<type>.allowFrom` doesn't land as [] (→ silent
      // DM block). open ⟺ allowFrom contains '*', so an open account backfills ['*'].
      const merged: GatewayAccount = { ...rootDefaults, ...acc };
      const accBindings = bindings.filter(
        (b) => b.match?.channel === type && b.match?.accountId === accountId,
      );
      const bindingRows: BindingRow[] = accBindings.map((b) => ({
        matchKind: b.match?.peer?.id
          ? b.match.peer.kind === 'group'
            ? 'group'
            : 'dm_peer'
          : 'catchall',
        matchPeer: b.match?.peer?.id ?? null,
        agentId: b.agentId ?? null,
      }));
      // replies = 'bound' if any binding routes to a real agent; else 'none' (noAgent).
      const replies: 'none' | 'bound' = accBindings.some((b) => b.agentId != null)
        ? 'bound'
        : 'none';
      const enabled = merged.enabled !== false;
      const allowFrom = merged.dmPolicy === 'open' ? ['*'] : (merged.allowFrom ?? []).map(String);
      out.push({
        channel: {
          type,
          accountId,
          label: merged.name?.trim() || accountId,
          enabled,
          replies,
          allowFrom,
          groupAllowFrom: (merged.groupAllowFrom ?? []).map(String),
          requireMention: merged.groups?.['*']?.requireMention ?? true,
          status: enabled ? 'active' : 'inactive',
          // whatsapp creds live on disk by accountId; telegram/discord tokens are
          // inline secrets (no disk dir) → no pointer. Never the creds themselves.
          authRef: type === 'whatsapp' ? `whatsapp/${accountId}` : null,
          settings: extractSettings(merged),
        },
        bindings: bindingRows,
      });
    }
  }
  return out;
}

/** The single source of truth for the key both sides compute. type:accountId, no
 *  gatewayId (single-gateway tracer). The gateway derives the identical string from
 *  the broadcast tag. */
export function channelKey(type: string, accountId: string): string {
  return `channel:${type}:${accountId}`;
}

/** The minimal resolved projection compared on both sides. STRICT allowlist — never
 *  spread the row: `config.get`/credentials must not leak into Valkey (consensus M2). */
export interface ChannelProjection {
  enabled: boolean;
  allowFrom: string[];
  groupAllowFrom: string[];
  requireMention: boolean;
  replies: 'none' | 'bound';
  /** Allowlisted transport knobs (P1-T2 backfill); never secrets. */
  settings: Record<string, unknown>;
  /** Creds POINTER (whatsapp: `whatsapp/<accountId>`; else null). Never the creds. */
  authRef: string | null;
}

export function projectChannelRow(row: {
  enabled: boolean;
  allowFrom: string[] | null;
  groupAllowFrom: string[] | null;
  requireMention: boolean;
  replies: string;
  settings?: unknown;
  authRef?: string | null;
}): ChannelProjection {
  return {
    enabled: row.enabled,
    allowFrom: row.allowFrom ?? [],
    groupAllowFrom: row.groupAllowFrom ?? [],
    requireMention: row.requireMention,
    replies: row.replies === 'bound' ? 'bound' : 'none',
    settings:
      row.settings && typeof row.settings === 'object'
        ? (row.settings as Record<string, unknown>)
        : {},
    authRef: row.authRef ?? null,
  };
}

/** A channels-table row reduced to the fields the hydration endpoint reads. */
export interface ChannelRowLite {
  type: string;
  accountId: string | null;
  enabled: boolean;
  allowFrom: string[] | null;
  groupAllowFrom: string[] | null;
  requireMention: boolean;
  replies: string;
  settings?: unknown;
  authRef?: string | null;
  /** Owning org (channels.tenant_id) — the DB source of accountOrgs for P4. */
  tenantId?: string;
  /** Set => account is USER-scoped (follows this person across orgs); null/absent
   *  => ORG-scoped via tenantId (P0 classification primitive, channel-scoping-fix §3). */
  ownerProfileId?: string | null;
}
export interface HydrationItem {
  accountId: string;
  type: string;
  /** Owning org id — the gateway derives accountOrgs[type][accountId] from this (P4). */
  orgId: string | null;
  /** Set => USER-scoped account (visible to this profile in every org); null =>
   *  classify by orgId instead. Additive — P0 carries the class, no enforcement yet. */
  ownerProfileId: string | null;
  projection: ChannelProjection;
  /** Spec 043: whether the owning org's plan includes `ai` (agent replies). Read by the gateway mirror. */
  aiEnabled: boolean;
}

/** The channel types the gateway mirror covers (P3-T1: all three, not whatsapp-only). */
const HYDRATABLE_TYPES = new Set(['whatsapp', 'telegram', 'discord']);

/** Pure: rows → hydration items for the gateway pull. All migrated channel types,
 *  account-keyed; allowlisted projection (settings/authRef pointer — never secrets).
 *  Shared by the /api/internal/channels/resolved route. */
export function toResolvedChannels(
  rows: ChannelRowLite[],
  /** tenantId → `ai` allowed; a missing org (or a null tenantId) is `true`. */
  aiEnabledByOrg: ReadonlyMap<string, boolean> = new Map(),
): HydrationItem[] {
  return rows
    .filter(
      (r): r is ChannelRowLite & { accountId: string } =>
        HYDRATABLE_TYPES.has(r.type) && typeof r.accountId === 'string' && r.accountId.length > 0,
    )
    .map((r) => ({
      accountId: r.accountId,
      type: r.type,
      orgId: r.tenantId ?? null,
      ownerProfileId: r.ownerProfileId ?? null,
      projection: projectChannelRow(r),
      aiEnabled: r.tenantId ? (aiEnabledByOrg.get(r.tenantId) ?? true) : true,
    }));
}

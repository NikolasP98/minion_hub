import { verifiedInstagramScopes } from '$server/services/meta/instagram-qa-owner';
import { sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { decrypt } from '$server/auth/crypto';
import type { CoreTx } from '$server/db/with-org-core';

// Shared by the sibling /media and /comments endpoints (spec
// 2026-07-05-socials-rename-detail-pages.md §5.3/§5.4) — kept out of any
// +server.ts because it's not a route handler and this repo's prod build
// rejects non-handler exports from route files.

function decryptOrNull(
  ciphertext: string | null | undefined,
  iv: string | null | undefined,
): string | null {
  if (!ciphertext || !iv) return null;
  try {
    return decrypt(ciphertext, iv);
  } catch {
    return null;
  }
}

type PostTokenRow = {
  platform: string | null;
  page_token_ciphertext: string | null;
  page_token_iv: string | null;
  conn_token_ciphertext: string | null;
  conn_token_iv: string | null;
};

type OwnedPost = PostTokenRow & {
  asset_id: string;
  connection_id: string;
  updated_at: string;
  asset_kind: string;
  connection_kind: string;
  parent_page_id: string | null;
  granted_scopes: unknown;
  asset_external_id: string;
  asset_meta: unknown;
  provider_id: string | null;
};

async function ownedPost(
  tx: CoreTx,
  orgId: string,
  postId: string,
  lock = false,
): Promise<OwnedPost | undefined> {
  const [row] = await tx.execute<OwnedPost>(sql`
    select p.platform, a.id as asset_id, a.kind as asset_kind, a.parent_page_id,
           a.page_token_ciphertext, a.page_token_iv, c.kind as connection_kind,
           c.id as connection_id, c.updated_at::text as updated_at,
           c.granted_scopes, a.external_id as asset_external_id, a.meta as asset_meta, c.fb_user_id as provider_id,
           c.token_ciphertext as conn_token_ciphertext,
           c.token_iv as conn_token_iv
      from public.meta_post_insights p
      join public.meta_assets a on a.org_id = p.org_id and a.id = p.asset_id
      join public.meta_connections c on c.org_id = a.org_id and c.id = a.connection_id
     where p.org_id = ${orgId} and p.post_id = ${postId} and a.enabled
       and c.status in ('active', 'expiring')
       and (c.token_expires_at is null or c.token_expires_at > clock_timestamp())
     limit 1
     ${lock ? sql`for share of a, c` : sql``}
  `);
  return row;
}

export async function resolveQualifiedPostToken(
  ctx: CoreCtx,
  postId: string,
  operation: 'media' | 'comments',
  includeInstagram: boolean,
) {
  const row = await withOrgCore(ctx, (tx) => ownedPost(tx, ctx.tenantId, postId));
  if (!row) return null;
  if (row.platform === 'fb' && row.asset_kind === 'page' && row.connection_kind === 'flb') {
    const token = decryptOrNull(row.page_token_ciphertext, row.page_token_iv);
    return token ? { platform: 'fb' as const, token } : null;
  }
  if (
    !includeInstagram ||
    row.platform !== 'ig' ||
    row.asset_kind !== 'ig' ||
    row.connection_kind !== 'ig_login' ||
    row.parent_page_id ||
    !Array.isArray(row.granted_scopes)
  )
    return null;

  const basic = 'instagram_business_basic';
  const needed = operation === 'comments' ? 'instagram_business_manage_comments' : basic;
  function eligible(value: OwnedPost) {
    if (
      value.platform !== 'ig' ||
      value.asset_kind !== 'ig' ||
      value.connection_kind !== 'ig_login' ||
      value.parent_page_id ||
      !Array.isArray(value.granted_scopes)
    )
      return false;
    const proven = verifiedInstagramScopes(
      {
        orgId: ctx.tenantId,
        connectionId: value.connection_id,
        kind: value.asset_kind,
        parentPageId: value.parent_page_id,
        externalId: value.asset_external_id,
        meta: value.asset_meta,
      },
      {
        orgId: ctx.tenantId,
        id: value.connection_id,
        kind: value.connection_kind,
        fbUserId: value.provider_id,
        tokenCiphertext: value.conn_token_ciphertext,
        tokenIv: value.conn_token_iv,
        grantedScopes: value.granted_scopes,
      },
    );
    return (
      (proven ?? (value.granted_scopes.length > 1 ? value.granted_scopes : [])).includes(needed) &&
      value.granted_scopes.includes(basic)
    );
  }

  if (!eligible(row)) return null;
  const token = decryptOrNull(row.conn_token_ciphertext, row.conn_token_iv);
  if (!token) return null;
  return {
    platform: 'ig' as const,
    token,
    async current(tx: CoreTx) {
      const latest = await ownedPost(tx, ctx.tenantId, postId, true);
      return (
        latest !== undefined &&
        eligible(latest) &&
        latest.conn_token_ciphertext === row.conn_token_ciphertext &&
        latest.conn_token_iv === row.conn_token_iv &&
        latest.asset_id === row.asset_id &&
        latest.connection_id === row.connection_id &&
        latest.updated_at === row.updated_at
      );
    },
  };
}

/**
 * Resolve the post's platform + a usable Graph token, reusing the same
 * asset/connection shape meta-sync.service.ts's syncPosts does: the FB page's
 * own page token for 'fb', the owning connection's token for 'ig' (the
 * IG-Login token family — see graph-read.ts's `versioned: false` IG host).
 */
export async function resolvePostToken(
  ctx: CoreCtx,
  postId: string,
): Promise<{ platform: 'fb' | 'ig'; token: string } | null> {
  return withOrgCore(ctx, async (tx) => {
    const rows = (await tx.execute(sql`
      select mi.platform,
             a.page_token_ciphertext,
             a.page_token_iv,
             c.token_ciphertext as conn_token_ciphertext,
             c.token_iv as conn_token_iv
      from meta_post_insights mi
      join meta_assets a on a.id = mi.asset_id
      left join meta_connections c on c.id = a.connection_id
      where mi.org_id = ${ctx.tenantId} and mi.post_id = ${postId}
      limit 1
    `)) as unknown as PostTokenRow[];
    let r = rows[0];
    if (!r) {
      const fallbackRows = (await tx.execute(sql`
        select ap.platform,
               a.page_token_ciphertext,
               a.page_token_iv,
               c.token_ciphertext as conn_token_ciphertext,
               c.token_iv as conn_token_iv
        from meta_ad_posts ap
        left join lateral (
          select ma.page_token_ciphertext, ma.page_token_iv
          from meta_assets ma
          where ma.org_id = ap.org_id
            and ma.kind = 'page'
            and ma.page_token_ciphertext is not null
          limit 1
        ) a on ap.platform = 'fb'
        left join lateral (
          select mc.token_ciphertext, mc.token_iv
          from meta_connections mc
          where mc.org_id = ap.org_id
            and mc.kind = 'ig_login'
            and mc.status <> 'revoked'
          limit 1
        ) c on ap.platform = 'ig'
        where ap.org_id = ${ctx.tenantId} and ap.post_id = ${postId}
        limit 1
      `)) as unknown as PostTokenRow[];
      r = fallbackRows[0];
    }
    if (!r) return null;
    if (r.platform !== 'fb' && r.platform !== 'ig') return null;
    const platform: 'fb' | 'ig' = r.platform === 'ig' ? 'ig' : 'fb';
    const token =
      platform === 'fb'
        ? decryptOrNull(r.page_token_ciphertext, r.page_token_iv)
        : decryptOrNull(r.conn_token_ciphertext, r.conn_token_iv);
    if (!token) return null;
    return { platform, token };
  });
}

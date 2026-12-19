import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { env } from '$env/dynamic/private';
import type { CoreCtx } from '$server/auth/core-ctx';
import { encrypt } from '$server/auth/crypto';
import type { CoreTx } from '$server/db/with-org-core';
import { metaAssets, metaConnections, metaSyncJobs } from '$server/db/pg-meta-schema';
import { ensureAccountInScopeInTransaction } from '../crm-contacts.service';
import { exchangeIgCodeForToken, exchangeIgLongLivedToken } from './graph-read';
import { requireMetaIgEnv } from './meta-connections.service';
import { qualifiedInstagramFetch, readInstagramResponseViewer } from './instagram-request';
import { withLockedInstagramPolicy, type InstagramRuntime } from './instagram-policy.service';
import { type InstagramOAuthIntent } from './instagram-oauth-intent';
import {
  expectedInstagramIdentity,
  explicitInstagramScopes,
  instagramBasic,
  instagramGrantEvidence,
  instagramGrantEvidenceKey,
  instagramMessages,
  instagramQaManager,
  instagramRefreshClaimKey,
  isSeededInstagramAnchor,
  verifiedInstagramScopes,
} from './instagram-qa-owner';

export function approvedInstagramOAuthScopes(): string[] | null {
  return explicitInstagramScopes(
    env.HUB_INSTAGRAM_QA_OAUTH_GRANTS?.split(',').map((value) => value.trim()) ?? [instagramBasic],
  );
}

export function instagramQaAuthorizationUrl(): URL {
  const fixture = new URL(env.HUB_INSTAGRAM_QA_PROVIDER_ORIGIN ?? '');
  if (fixture.protocol !== 'http:' || fixture.hostname !== '127.0.0.1') {
    throw new Error('Instagram OAuth fixture unavailable');
  }
  return new URL('/oauth/authorize', fixture.origin);
}

export function instagramQaRedirectUri(requestUrl: URL): string | null {
  if (requestUrl.protocol !== 'http:' || requestUrl.hostname !== '127.0.0.1' || !requestUrl.port) {
    return null;
  }
  return new URL('/api/meta/ig/callback', requestUrl.origin).href;
}

async function readTarget(tx: CoreTx, orgId: string, account: string) {
  const [connection] = await tx
    .select()
    .from(metaConnections)
    .where(
      and(
        eq(metaConnections.orgId, orgId),
        eq(metaConnections.kind, 'ig_login'),
        eq(metaConnections.fbUserId, account),
      ),
    )
    .for('update');
  const [asset] = await tx
    .select()
    .from(metaAssets)
    .where(
      and(
        eq(metaAssets.orgId, orgId),
        eq(metaAssets.kind, 'ig'),
        eq(metaAssets.externalId, account),
      ),
    )
    .for('update');
  if (!asset && !connection) return { incumbent: null, asset, connection };
  if (
    !asset ||
    !connection ||
    asset.parentPageId !== null ||
    asset.connectionId !== connection.id ||
    (connection.connectedBy !== null && connection.connectedBy !== instagramQaManager) ||
    (!isSeededInstagramAnchor(orgId, connection.id, asset.id) &&
      !verifiedInstagramScopes(asset, connection)) ||
    (asset.meta as Record<string, unknown> | null)?.[instagramRefreshClaimKey] !== undefined
  ) {
    throw new Error('Instagram connection ownership unavailable');
  }
  const incumbent = createHash('sha256')
    .update(
      JSON.stringify([
        asset.id,
        asset.enabled,
        connection.id,
        connection.connectedBy,
        connection.status,
        connection.updatedAt,
        connection.tokenCiphertext,
        connection.tokenIv,
        connection.tokenExpiresAt,
        connection.grantedScopes,
      ]),
    )
    .digest('hex');
  return { incumbent, asset, connection };
}

async function allowsConnect(tx: CoreTx, ctx: CoreCtx, wasAdmin: boolean) {
  if (ctx.profileId !== instagramQaManager) return false;
  const viewer = await readInstagramResponseViewer(tx, ctx, wasAdmin);
  return viewer?.can('ads', 'manage') === true;
}

export async function prepareInstagramOAuth(
  ctx: CoreCtx,
  runtime: InstagramRuntime,
  revision: number,
  wasAdmin: boolean,
) {
  const account = expectedInstagramIdentity(ctx.tenantId);
  const grants = approvedInstagramOAuthScopes();
  if (!account || !grants || !ctx.profileId) return null;
  instagramQaAuthorizationUrl();
  requireMetaIgEnv();
  if (Buffer.byteLength(env.HUB_INSTAGRAM_INTENT_SECRET ?? '') < 32) return null;
  const viewer = ctx.profileId;
  return withLockedInstagramPolicy(ctx, runtime, async (tx, policy) => {
    if (policy.mode !== 'qualified' || !policy.enabled || policy.revision !== revision) return null;
    if (!(await allowsConnect(tx, ctx, wasAdmin))) return null;
    const { incumbent, connection } = await readTarget(tx, ctx.tenantId, account);
    if (connection) {
      const currentGrants = explicitInstagramScopes(connection.grantedScopes);
      if (!currentGrants || !grants.every((grant) => currentGrants.includes(grant))) return null;
    }
    return { orgId: ctx.tenantId, viewer, account, grants, revision, incumbent };
  });
}

export async function instagramOAuthTargetCurrent(
  tx: CoreTx,
  ctx: CoreCtx,
  prepared: Pick<InstagramOAuthIntent, 'orgId' | 'viewer' | 'account' | 'incumbent'>,
  wasAdmin: boolean,
): Promise<boolean> {
  if (
    prepared.orgId !== ctx.tenantId ||
    prepared.viewer !== ctx.profileId ||
    prepared.account !== expectedInstagramIdentity(ctx.tenantId) ||
    !(await allowsConnect(tx, ctx, wasAdmin))
  )
    return false;
  return (await readTarget(tx, ctx.tenantId, prepared.account)).incumbent === prepared.incumbent;
}

export async function completeInstagramOAuth(
  ctx: CoreCtx,
  runtime: InstagramRuntime,
  intent: InstagramOAuthIntent,
  input: { code: string; redirectUri: string; wasAdmin: boolean },
) {
  const { code, redirectUri, wasAdmin } = input;
  if (
    redirectUri !== intent.redirectUri ||
    instagramQaRedirectUri(new URL(redirectUri)) !== redirectUri
  )
    return null;
  const grants = approvedInstagramOAuthScopes();
  if (!grants || JSON.stringify(grants) !== JSON.stringify(intent.grants)) return null;
  const { igAppId, igAppSecret } = requireMetaIgEnv();
  const fetchImpl = qualifiedInstagramFetch(ctx, runtime, intent.revision, (tx) =>
    instagramOAuthTargetCurrent(tx, ctx, intent, wasAdmin),
  );
  const first = await exchangeIgCodeForToken(
    { appId: igAppId, appSecret: igAppSecret, code, redirectUri },
    { fetchImpl },
  );
  const confirmed = explicitInstagramScopes(first.data?.permissions);
  if (
    !first.ok ||
    !first.data?.access_token ||
    first.data.user_id !== intent.account ||
    !confirmed ||
    JSON.stringify(confirmed) !== JSON.stringify(grants)
  )
    return null;

  const extended = await exchangeIgLongLivedToken(
    { appSecret: igAppSecret, shortToken: first.data.access_token },
    { fetchImpl },
  );
  const seconds = extended.data?.expires_in;
  if (
    !extended.ok ||
    !extended.data?.access_token ||
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds <= 0 ||
    seconds > 365 * 24 * 3600
  )
    return null;
  const { ciphertext, iv } = encrypt(extended.data.access_token);
  const credentials = { tokenCiphertext: ciphertext, tokenIv: iv };
  const expiresAt = new Date(Date.now() + seconds * 1000);
  return withLockedInstagramPolicy(ctx, runtime, async (tx, policy) => {
    if (
      policy.mode !== 'qualified' ||
      !policy.enabled ||
      policy.revision !== intent.revision ||
      !(await instagramOAuthTargetCurrent(tx, ctx, intent, wasAdmin))
    )
      return null;
    const { connection, asset } = await readTarget(tx, ctx.tenantId, intent.account);
    const patch = {
      ...credentials,
      tokenExpiresAt: expiresAt,
      grantedScopes: confirmed,
      status: 'active',
      connectedBy: connection ? connection.connectedBy : intent.viewer,
      updatedAt: new Date(),
    };
    const [saved] = connection
      ? await tx
          .update(metaConnections)
          .set(patch)
          .where(
            and(eq(metaConnections.id, connection.id), eq(metaConnections.orgId, ctx.tenantId)),
          )
          .returning()
      : await tx
          .insert(metaConnections)
          .values({
            ...patch,
            orgId: ctx.tenantId,
            kind: 'ig_login',
            fbUserId: intent.account,
          })
          .returning();
    if (!saved) throw new Error('Instagram connection unavailable');
    const meta = {
      ...(asset?.meta as Record<string, unknown> | undefined),
      [instagramGrantEvidenceKey]: instagramGrantEvidence(intent.account, credentials, confirmed),
    };
    if (asset) {
      await tx
        .update(metaAssets)
        .set({ meta })
        .where(and(eq(metaAssets.id, asset.id), eq(metaAssets.orgId, ctx.tenantId)));
    } else {
      await tx.insert(metaAssets).values({
        orgId: ctx.tenantId,
        kind: 'ig',
        externalId: intent.account,
        connectionId: saved.id,
        meta,
      });
    }
    if (!asset || asset.enabled) {
      await ensureAccountInScopeInTransaction(tx, ctx.tenantId, 'instagram', intent.account);
      const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const kinds = confirmed.includes(instagramMessages)
        ? ['posts', 'messages', 'messages_tail']
        : ['posts'];
      await tx
        .insert(metaSyncJobs)
        .values(kinds.map((kind) => ({ orgId: ctx.tenantId, kind, since })))
        .onConflictDoNothing();
    }
    const committed = await readTarget(tx, ctx.tenantId, intent.account);
    return { ...intent, incumbent: committed.incumbent };
  });
}

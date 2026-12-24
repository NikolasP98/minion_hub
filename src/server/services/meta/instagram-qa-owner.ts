import { createHash } from 'node:crypto';
import type { MetaAsset, MetaConnection } from '$server/db/pg-meta-schema';

const alpha = '68778d95-86e2-594c-9994-f85cf4f3804e';
const beta = '2a885547-7ea0-5e8b-9ab4-48722931e527';

// Deterministic GoTrue persona seeded for approval e5781.
export const instagramQaManager = '23979624-15d5-5d3b-94df-89250debfbb9';

export const instagramBasic = 'instagram_business_basic';
export const instagramComments = 'instagram_business_manage_comments';
export const instagramMessages = 'instagram_business_manage_messages';
const approvedScopes = new Set([instagramBasic, instagramComments, instagramMessages]);

export function expectedInstagramIdentity(orgId: string): string | null {
  if (orgId === alpha) return '17841400000000001';
  if (orgId === beta) return '17841400000000002';
  return null;
}

export function isSeededInstagramAnchor(orgId: string, connectionId: string, assetId: string) {
  return orgId === alpha
    ? connectionId === 'b4661bf5-b879-5baa-bc99-051e6d923a2d' &&
        assetId === 'a20de1c8-adb3-5d83-abd3-aba7347dcee9'
    : orgId === beta &&
        connectionId === '47006f05-36f2-5146-81b1-cf942f61d879' &&
        assetId === '9d71a363-f910-54f4-80d9-dd17f3e39ae4';
}

export function explicitInstagramScopes(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.includes(instagramBasic)) return null;
  if (!value.every((scope) => typeof scope === 'string' && approvedScopes.has(scope))) return null;
  return [...new Set<string>(value)].sort();
}

export function instagramCredentialGeneration(
  connection: Pick<MetaConnection, 'tokenCiphertext' | 'tokenIv'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([connection.tokenCiphertext, connection.tokenIv]))
    .digest('hex');
}

export const instagramGrantEvidenceKey = 'instagramQaGrants';
export const instagramRefreshClaimKey = 'instagramQaRefresh';

export const instagramRefreshRetryKey = 'instagramQaRefreshRetry';

export type InstagramRefreshRetry = {
  credential: string;
  revision: number;
  attempts: number;
  until: number;
};

export function instagramRefreshRetry(
  asset: MetaAsset,
  connection: MetaConnection,
  revision: number,
): InstagramRefreshRetry | undefined {
  const raw = (asset.meta as Record<string, unknown> | null)?.[instagramRefreshRetryKey];
  if (!raw || typeof raw !== 'object') return;
  const retry = raw as Partial<InstagramRefreshRetry>;
  if (
    retry.revision !== revision ||
    retry.credential !== instagramCredentialGeneration(connection) ||
    typeof retry.attempts !== 'number' ||
    !Number.isSafeInteger(retry.attempts) ||
    retry.attempts < 1 ||
    retry.attempts > 5 ||
    typeof retry.until !== 'number' ||
    !Number.isSafeInteger(retry.until)
  )
    return;
  return { credential: retry.credential, revision, attempts: retry.attempts, until: retry.until };
}

export function instagramGrantEvidence(
  identity: string,
  credentials: Pick<MetaConnection, 'tokenCiphertext' | 'tokenIv'>,
  scopes: string[],
) {
  return { identity, generation: instagramCredentialGeneration(credentials), scopes };
}

export function verifiedInstagramScopes(
  asset: Pick<
    MetaAsset,
    'orgId' | 'connectionId' | 'kind' | 'parentPageId' | 'externalId' | 'meta'
  >,
  connection: Pick<
    MetaConnection,
    'orgId' | 'id' | 'kind' | 'fbUserId' | 'tokenCiphertext' | 'tokenIv' | 'grantedScopes'
  >,
): string[] | null {
  const identity = expectedInstagramIdentity(connection.orgId);
  if (
    !identity ||
    connection.kind !== 'ig_login' ||
    connection.fbUserId !== identity ||
    !connection.tokenCiphertext ||
    !connection.tokenIv ||
    asset.orgId !== connection.orgId ||
    asset.connectionId !== connection.id ||
    asset.kind !== 'ig' ||
    asset.parentPageId !== null ||
    asset.externalId !== identity
  )
    return null;

  const proof = (asset.meta as Record<string, unknown> | null)?.[instagramGrantEvidenceKey];
  if (!proof || typeof proof !== 'object') return null;
  const claim = proof as Record<string, unknown>;
  const scopes = explicitInstagramScopes(claim.scopes);
  const connectionScopes = explicitInstagramScopes(connection.grantedScopes);
  return claim.identity === identity &&
    claim.generation === instagramCredentialGeneration(connection) &&
    scopes &&
    connectionScopes &&
    JSON.stringify(scopes) === JSON.stringify(connectionScopes)
    ? scopes
    : null;
}

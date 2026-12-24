import { describe, expect, it } from 'vitest';
import { readInstagramOAuthIntent, signInstagramOAuthIntent } from './instagram-oauth-intent';
import {
  explicitInstagramScopes,
  instagramGrantEvidence,
  verifiedInstagramScopes,
} from './instagram-qa-owner';

const secret = 'synthetic-oauth-intent-secret-for-unit-test-only';
const orgId = '68778d95-86e2-594c-9994-f85cf4f3804e';
const account = '17841400000000001';
const input = {
  orgId,
  account,
  viewer: 'dbbd01a1-7c1d-48b1-ab55-041ed5ba7950',
  revision: 2,
  grants: ['instagram_business_basic'],
  incumbent: null,
  redirectUri: 'http://127.0.0.1:4002/api/meta/ig/callback',
};

describe('qualified Instagram OAuth intent', () => {
  it('binds the same cookie to one explicit flow, account, operation set and revision', () => {
    const state = signInstagramOAuthIntent(input, secret, 10)!;
    expect(readInstagramOAuthIntent(state, state, secret, 20)).toMatchObject({
      ...input,
      family: 'instagram-login',
      operation: 'connect',
    });
    expect(signInstagramOAuthIntent(input, secret, 10)).not.toBe(state);
    expect(readInstagramOAuthIntent(state, state + 'other', secret, 20)).toBeNull();
    expect(readInstagramOAuthIntent(state, state, secret, 300011)).toBeNull();
    expect(readInstagramOAuthIntent(state, state, secret + 'different', 20)).toBeNull();
  });

  it('separates a verified basic-only credential from the implicit legacy fallback', () => {
    const grants = explicitInstagramScopes(input.grants)!;
    expect(grants).toEqual(input.grants);
    expect(explicitInstagramScopes(undefined)).toBeNull();
    expect(explicitInstagramScopes(['instagram_business_manage_messages'])).toBeNull();
    const connection = {
      orgId,
      id: 'fixture-connection',
      kind: 'ig_login',
      fbUserId: account,
      tokenCiphertext: 'synthetic-ciphertext',
      tokenIv: 'synthetic-iv',
      grantedScopes: grants,
    };
    const asset = {
      orgId,
      kind: 'ig',
      connectionId: connection.id,
      externalId: account,
      parentPageId: null,
      meta: { instagramQaGrants: instagramGrantEvidence(account, connection, grants) },
    };
    expect(verifiedInstagramScopes(asset, connection)).toEqual(grants);
    expect(verifiedInstagramScopes({ ...asset, meta: {} }, connection)).toBeNull();
    expect(
      verifiedInstagramScopes({ ...asset, connectionId: 'competing-owner' }, connection),
    ).toBeNull();
    expect(verifiedInstagramScopes(asset, { ...connection, tokenIv: 'new-iv' })).toBeNull();
  });
});

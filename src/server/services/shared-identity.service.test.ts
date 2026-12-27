import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  GET as listRoute,
  POST as subscribeRoute,
} from '../../routes/api/shared-identities/+server';
import { DELETE as unsubscribeRoute } from '../../routes/api/shared-identities/[identityId]/+server';
import {
  GET as adminListRoute,
  POST as adminRoute,
} from '../../routes/api/shared-identities/manage/+server';
import { load as loadConnections } from '../../routes/(app)/account/connections/+page.server';
import { googleWorkspaceAvailability } from './google-workspace-policy';

vi.mock('./google-workspace-policy', { spy: true });

// shared-identity.service talks to Supabase via `supabaseAdmin()` query chains
// plus two credential getters imported directly. Mock all three the same way
// sibling service tests do: a chain-recording Proxy for supabaseAdmin (see
// user.service.test.ts), plain vi.fn() stubs for the credential getters (see
// identity.service.test.ts).

const getGoogleCredential = vi.fn();
vi.mock('./identity.service', () => ({
  getGoogleCredential: (...args: unknown[]) => getGoogleCredential(...args),
}));

const getGoogleCredentialFromSupabase = vi.fn();
vi.mock('./supabase-credential', () => ({
  getGoogleCredentialFromSupabase: (...args: unknown[]) => getGoogleCredentialFromSupabase(...args),
  listOAuthIdentitiesFromSupabase: async () => [],
  listChannelIdentitiesFromSupabase: async () => [],
}));

// Table fixtures + a tiny filter engine that actually applies the recorded
// .eq()/.in() chain (like Postgres would), so a test fails if the service
// stops passing an org filter rather than because the mock special-cased it.
type Row = Record<string, unknown>;
let fixtures: Record<string, Row[]> = {};
const writes = vi.fn();
const reads = vi.fn();
let cleanupError: Error | undefined;

function applyChain(rows: Row[], methods: unknown[][]): Row[] {
  let result = rows;
  for (const [op, ...args] of methods) {
    if (op === 'eq') {
      const [col, val] = args as [string, unknown];
      result = result.filter((r) => r[col] === val);
    } else if (op === 'neq') {
      const [col, val] = args as [string, unknown];
      result = result.filter((r) => r[col] !== val);
    } else if (op === 'in') {
      const [col, vals] = args as [string, unknown[]];
      const set = new Set(vals);
      result = result.filter((r) => set.has(r[col]));
    }
  }
  return result;
}

function makeAdmin() {
  function from(table: string) {
    reads(table);
    const methods: unknown[][] = [];
    const handler: ProxyHandler<object> = {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(readResult()).then(res, rej);
        }
        if (prop === 'maybeSingle') {
          return () => {
            const result = readResult();
            return Promise.resolve({ data: result.data?.[0] ?? null, error: result.error });
          };
        }
        return (...args: unknown[]) => {
          methods.push([prop, ...args]);
          return proxy;
        };
      },
    };
    function readResult() {
      const rows = applyChain(fixtures[table] ?? [], methods);
      const mutation = methods.find(([op]) => ['delete', 'upsert', 'update'].includes(String(op)));
      if (mutation) {
        writes(
          table,
          mutation,
          methods.filter(([op]) => op === 'eq'),
        );
        if (mutation[0] === 'delete') {
          fixtures[table] = (fixtures[table] ?? []).filter((row) => !rows.includes(row));
        } else if (mutation[0] === 'upsert' && table === 'identity_subscriptions') {
          const row = mutation[1] as Row;
          const existing = fixtures[table].find(
            (sub) =>
              sub.identity_id === row.identity_id &&
              sub.subscriber_profile_id === row.subscriber_profile_id,
          );
          if (existing) Object.assign(existing, row);
          else fixtures[table].push(row);
        } else if (mutation[0] === 'update') {
          const values = mutation[1] as Row;
          // A native PostgreSQL fixture separately exercises the real trigger.
          if (table === 'user_identities' && typeof values.shareable === 'boolean') {
            const clearedIds = rows
              .filter((row) => !values.shareable || !row.shareable)
              .map((row) => row.id);
            if (clearedIds.length > 0 && cleanupError) {
              return { data: null, error: cleanupError };
            }
            fixtures.identity_subscriptions = fixtures.identity_subscriptions.filter(
              (row) => !clearedIds.includes(row.identity_id),
            );
          }
          rows.forEach((row) => Object.assign(row, values));
        }
      }
      return { data: rows, error: null };
    }
    const proxy: Record<string, unknown> = new Proxy({}, handler);
    return proxy;
  }
  return { from };
}

vi.mock('$server/supabase', () => ({ supabaseAdmin: () => makeAdmin() }));

import {
  listAvailableSharedIdentities,
  listOrgSubscriptionEdges,
  resolveFeedGoogleCredentials,
} from './shared-identity.service';

const ORG_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const ORG_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const ID_B = 'eeeeeeee-0000-0000-0000-000000000005';
const SUB = '11111111-0000-0000-0000-000000000001';
const OWNER_B = '22222222-0000-0000-0000-000000000002';
const OWNER_A = '33333333-0000-0000-0000-000000000003';
const STRANGER = '99999999-0000-0000-0000-000000000009';

beforeEach(() => {
  vi.clearAllMocks();
  cleanupError = undefined;
  vi.mocked(googleWorkspaceAvailability).mockReturnValue({ gmail: true, calendar: true });
  // Subscriber belongs to BOTH orgs. Identity id-a is shared/subscribed only
  // in orgA; id-b only in orgB. Any test scoping to orgB must never surface
  // id-a — that's the cross-tenant leak this fix closes.
  fixtures = {
    organization_members: [
      { profile_id: SUB, organization_id: ORG_B },
      { profile_id: SUB, organization_id: ORG_A },
      { profile_id: OWNER_B, organization_id: ORG_B },
      { profile_id: OWNER_A, organization_id: ORG_A },
    ],
    user_identities: [
      {
        id: ID_B,
        user_id: OWNER_B,
        provider: 'google',
        external_id: 'owner-b@example.test',
        secret_ciphertext: 'opaque-synthetic-grant',
        secret_iv: 'synthetic-iv',
        display_name: 'B Identity',
        shareable: true,
      },
      {
        id: 'id-a',
        user_id: OWNER_A,
        provider: 'google',
        external_id: 'owner-a@example.test',
        display_name: 'A Identity',
        shareable: true,
      },
    ],
    profiles: [
      { id: OWNER_B, display_name: 'Owner B', account_type: 'service' },
      { id: OWNER_A, display_name: 'Owner A' },
    ],
    identity_subscriptions: [
      { identity_id: ID_B, subscriber_profile_id: SUB, organization_id: ORG_B },
      { identity_id: 'id-a', subscriber_profile_id: SUB, organization_id: ORG_A },
    ],
  };
});

describe('listAvailableSharedIdentities', () => {
  it('does not return identities shared only in a different org (orgA) when scoped to orgB', async () => {
    const available = await listAvailableSharedIdentities(SUB, ORG_B);
    expect(available.map((a) => a.identityId)).toEqual([ID_B]);
  });

  it('returns [] when the subscriber is not a member of the given org', async () => {
    const available = await listAvailableSharedIdentities(STRANGER, ORG_B);
    expect(available).toEqual([]);
  });
});

describe('resolveFeedGoogleCredentials', () => {
  it('returns the own identity plus only the shared identity subscribed in orgId, never a different org', async () => {
    getGoogleCredential.mockResolvedValue({ email: 'me@x.com', adc: { type: 'authorized_user' } });
    getGoogleCredentialFromSupabase.mockImplementation(async (ownerId: string) =>
      ownerId === OWNER_B ? { email: 'ownerb@x.com', adc: { type: 'authorized_user' } } : null,
    );

    const result = await resolveFeedGoogleCredentials(
      { db: {} as never, tenantId: ORG_B },
      SUB,
      ORG_B,
    );

    expect(result).toEqual([
      { email: 'me@x.com', adc: { type: 'authorized_user' }, shared: false },
      {
        email: 'ownerb@x.com',
        adc: { type: 'authorized_user' },
        shared: true,
        ownerName: 'Owner B',
      },
    ]);
    expect(getGoogleCredentialFromSupabase).not.toHaveBeenCalledWith(OWNER_A);
  });

  it('fails closed: with no orgId, returns ONLY the own identity, no shared lookups at all', async () => {
    getGoogleCredential.mockResolvedValue({ email: 'me@x.com', adc: { type: 'authorized_user' } });

    const result = await resolveFeedGoogleCredentials({ db: {} as never, tenantId: ORG_B }, SUB);

    expect(result).toEqual([
      { email: 'me@x.com', adc: { type: 'authorized_user' }, shared: false },
    ]);
    expect(getGoogleCredentialFromSupabase).not.toHaveBeenCalled();
  });
});

const paused = { gmail: false, calendar: false };
const otherIdentity = {
  id: 'id-other',
  user_id: OWNER_B,
  provider: 'outlook',
  external_id: 'outlook-fixture@example.test',
  display_name: 'Other inbox',
  shareable: true,
};
const requestLocals = {
  user: { id: SUB, supabaseId: SUB, role: 'admin' },
  orgId: ORG_B,
  tenantCtx: { tenantId: ORG_B },
};

function routeEvent(body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  return {
    locals: requestLocals,
    request: new Request('https://hub.fixture.test', {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    url: new URL(`https://hub.fixture.test/?profileId=${OWNER_B}`),
    params: { identityId: ID_B },
  } as unknown as Parameters<typeof listRoute>[0];
}

function revokeEvent(sourceOrg = ORG_B, activeOrg = ORG_B) {
  const event = routeEvent(undefined, 'DELETE');
  event.url.searchParams.set('organizationId', sourceOrg);
  return { ...event, locals: { ...event.locals, orgId: activeOrg } };
}

it('rejects missing, invalid and ambiguous revoke scope before accessing storage', async () => {
  const missingOrg = routeEvent(undefined, 'DELETE');
  const invalidId = { ...revokeEvent(), params: { identityId: 'invalid' } };
  const ambiguousOrg = revokeEvent();
  ambiguousOrg.url.searchParams.append('organizationId', ORG_A);
  for (const event of [missingOrg, invalidId, ambiguousOrg, revokeEvent('invalid')]) {
    await expect(unsubscribeRoute(event)).rejects.toMatchObject({ status: 400 });
  }
  expect(reads).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
});

it('preserves a newer enrollment after the owner and subscriber switch orgs', async () => {
  fixtures.user_identities[0].provider = 'outlook';
  fixtures.organization_members = fixtures.organization_members.map((member) =>
    member.profile_id === OWNER_B ? { ...member, organization_id: ORG_A } : member,
  );
  const staleView = await (await listRoute(routeEvent())).json();
  expect(staleView.available).toContainEqual({
    identityId: ID_B,
    organizationId: ORG_B,
    subscribed: true,
    revokeOnly: true,
  });

  const enroll = routeEvent({ identityId: ID_B });
  expect(
    (await subscribeRoute({ ...enroll, locals: { ...enroll.locals, orgId: ORG_A } })).status,
  ).toBe(200);
  const newEnrollment = {
    identity_id: ID_B,
    subscriber_profile_id: SUB,
    organization_id: ORG_A,
  };
  expect(fixtures.identity_subscriptions).toContainEqual(newEnrollment);

  writes.mockClear();
  await expect(unsubscribeRoute(revokeEvent(ORG_B, ORG_A))).rejects.toMatchObject({ status: 409 });
  expect(writes).not.toHaveBeenCalled();
  expect((await unsubscribeRoute(revokeEvent(ORG_B, ORG_B))).status).toBe(200);
  expect(fixtures.identity_subscriptions).toContainEqual(newEnrollment);

  expect((await unsubscribeRoute(revokeEvent(ORG_A, ORG_A))).status).toBe(200);
  expect(fixtures.identity_subscriptions).not.toContainEqual(newEnrollment);
});

it.each([paused, { gmail: true, calendar: false }, { gmail: false, calendar: true }])(
  'redacts and denies admission to the indivisible Google feed when availability is %j',
  async (availability) => {
    vi.mocked(googleWorkspaceAvailability).mockReturnValue(availability);
    const hiddenGoogleIdentity = {
      ...fixtures.user_identities[0],
      id: 'id-new',
      external_id: 'new-paused-mailbox@example.test',
      display_name: 'Hidden mailbox name',
    };
    fixtures.user_identities.push(otherIdentity, hiddenGoogleIdentity, {
      ...hiddenGoogleIdentity,
      id: 'id-unshared',
      shareable: false,
    });
    fixtures.identity_subscriptions.push(
      { identity_id: 'id-other', subscriber_profile_id: SUB, organization_id: ORG_B },
      { identity_id: 'id-new', subscriber_profile_id: STRANGER, organization_id: ORG_B },
    );
    const originalRows = structuredClone(fixtures.user_identities);
    const originalSubscriptions = structuredClone(fixtures.identity_subscriptions);
    const listed = await (await listRoute(routeEvent())).json();
    const page = await loadConnections({
      locals: requestLocals,
      depends: vi.fn(),
    } as unknown as Parameters<typeof loadConnections>[0]);

    expect(page?.sharedIdentities).toEqual(listed.available);
    expect(listed.available).toEqual([
      expect.objectContaining({ identityId: 'id-other', provider: 'outlook' }),
      { identityId: ID_B, organizationId: ORG_B, subscribed: true, revokeOnly: true },
    ]);
    const admin = await (await adminListRoute(routeEvent())).json();
    expect(admin.identities).toEqual([
      { id: ID_B, shareable: true, revokeOnly: true },
      expect.objectContaining({ id: 'id-other', provider: 'outlook' }),
      { id: 'id-new', shareable: true, revokeOnly: true },
    ]);
    expect(await listOrgSubscriptionEdges({ db: {} as never, tenantId: ORG_B })).toEqual([
      { ownerProfileId: OWNER_B, subscriberProfileId: SUB },
    ]);

    for (const identityId of ['id-new', ID_B, 'id-unshared']) {
      await expect(subscribeRoute(routeEvent({ identityId }))).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        adminRoute(routeEvent({ kind: 'shareable', identityId, shareable: true })),
      ).rejects.toMatchObject({ status: 400 });
    }

    reads.mockClear();
    expect(
      await resolveFeedGoogleCredentials({ db: {} as never, tenantId: ORG_B }, SUB, ORG_B),
    ).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(getGoogleCredential).not.toHaveBeenCalled();
    expect(getGoogleCredentialFromSupabase).not.toHaveBeenCalled();
    expect(fixtures.user_identities).toEqual(originalRows);
    expect(fixtures.identity_subscriptions).toEqual(originalSubscriptions);
  },
);

it('preserves scoped revoke, unshare and non-Google changes while Google is paused', async () => {
  vi.mocked(googleWorkspaceAvailability).mockReturnValue(paused);
  fixtures.user_identities.push(otherIdentity, {
    ...otherIdentity,
    id: 'id-other-unshared',
    shareable: false,
  });
  const existingOtherSubscriber = {
    identity_id: ID_B,
    subscriber_profile_id: STRANGER,
    organization_id: ORG_B,
  };
  fixtures.identity_subscriptions.push(existingOtherSubscriber);
  const initialIdentity = { ...fixtures.user_identities[0] };
  expect((await unsubscribeRoute(revokeEvent())).status).toBe(200);
  expect(fixtures.identity_subscriptions).toEqual([
    { identity_id: 'id-a', subscriber_profile_id: SUB, organization_id: ORG_A },
    existingOtherSubscriber,
  ]);

  expect(
    (await adminRoute(routeEvent({ kind: 'shareable', identityId: ID_B, shareable: false })))
      .status,
  ).toBe(200);
  const { shareable, updated_at: updatedAt, ...stored } = fixtures.user_identities[0];
  const { shareable: _initialFlag, ...original } = initialIdentity;
  expect(stored).toEqual(original);
  expect(fixtures.identity_subscriptions).toEqual([
    { identity_id: 'id-a', subscriber_profile_id: SUB, organization_id: ORG_A },
  ]);
  expect(shareable).toBe(false);
  expect(updatedAt).toEqual(expect.any(String));

  expect((await subscribeRoute(routeEvent({ identityId: 'id-other' }))).status).toBe(200);
  expect(writes).toHaveBeenCalledWith(
    'identity_subscriptions',
    [
      'upsert',
      {
        identity_id: 'id-other',
        subscriber_profile_id: SUB,
        organization_id: ORG_B,
      },
      { onConflict: 'identity_id,subscriber_profile_id' },
    ],
    [],
  );
  expect(
    (
      await adminRoute(
        routeEvent({ kind: 'shareable', identityId: 'id-other-unshared', shareable: true }),
      )
    ).status,
  ).toBe(200);
  expect(
    fixtures.user_identities.find((identity) => identity.id === 'id-other-unshared')?.shareable,
  ).toBe(true);
  expect(getGoogleCredential).not.toHaveBeenCalled();
  expect(getGoogleCredentialFromSupabase).not.toHaveBeenCalled();
});

it.each(['google', 'outlook'])(
  'keeps an opaque active-org revoke control when the %s mailbox owner leaves',
  async (provider) => {
    fixtures.user_identities[0].provider = provider;
    fixtures.organization_members = fixtures.organization_members.filter(
      (member) => member.profile_id !== OWNER_B,
    );
    const page = await loadConnections({
      locals: requestLocals,
      depends: vi.fn(),
    } as unknown as Parameters<typeof loadConnections>[0]);
    const expected = [
      { identityId: ID_B, organizationId: ORG_B, subscribed: true, revokeOnly: true },
    ];
    expect(page?.sharedIdentities).toEqual(expected);
    expect(await (await listRoute(routeEvent())).json()).toEqual({ available: expected });
    await expect(subscribeRoute(routeEvent({ identityId: ID_B }))).rejects.toMatchObject({
      status: 400,
    });
    expect(writes).not.toHaveBeenCalled();

    expect((await unsubscribeRoute(revokeEvent())).status).toBe(200);
    expect(fixtures.identity_subscriptions).toEqual([
      { identity_id: 'id-a', subscriber_profile_id: SUB, organization_id: ORG_A },
    ]);
  },
);

it('keeps an eligible inbox visible without projecting its subscription from another org', async () => {
  fixtures.organization_members.push({ profile_id: OWNER_A, organization_id: ORG_B });
  expect(await listAvailableSharedIdentities(SUB, ORG_B)).toContainEqual(
    expect.objectContaining({ identityId: 'id-a', provider: 'google', subscribed: false }),
  );
});

it('surfaces an atomic cleanup failure and accepts retry before reshare', async () => {
  fixtures.user_identities[0].provider = 'outlook';
  const unshare = () =>
    adminRoute(routeEvent({ kind: 'shareable', identityId: ID_B, shareable: false }));
  const originalIdentity = structuredClone(fixtures.user_identities[0]);
  const originalSubscriptions = structuredClone(fixtures.identity_subscriptions);

  cleanupError = new Error('synthetic cleanup failure');
  await expect(unshare()).rejects.toMatchObject({ status: 400 });
  expect(fixtures.user_identities[0]).toEqual(originalIdentity);
  expect(fixtures.identity_subscriptions).toEqual(originalSubscriptions);

  cleanupError = undefined;
  expect((await unshare()).status).toBe(200);
  expect(
    (await adminRoute(routeEvent({ kind: 'shareable', identityId: ID_B, shareable: true }))).status,
  ).toBe(200);
  expect(fixtures.identity_subscriptions).toEqual([originalSubscriptions[1]]);
  expect(fixtures.user_identities[0]).toEqual({
    ...originalIdentity,
    updated_at: expect.any(String),
  });
});

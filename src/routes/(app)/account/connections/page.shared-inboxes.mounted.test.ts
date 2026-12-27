// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import SharedAccountsPanel from '$lib/components/users/SharedAccountsPanel.svelte';
import Connections from './+page.svelte';

vi.mock('$app/navigation', async (original) => ({
  ...(await original<object>()),
  invalidate: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type ConnectionsData = ComponentProps<typeof Connections>['data'];

const hiddenAddress = 'hidden-inbox@example.test';
const hiddenName = 'Hidden inbox fixture';

it('mounts Account Connections with revoke-only unavailable access, plus separate login and non-Google controls', async () => {
  const fetch = vi.fn(async (_path: string, _options?: RequestInit) => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const revokeOnly = {
    identityId: 'paused',
    organizationId: 'aaaaaaaa-0000-0000-0000-000000000001',
    subscribed: true,
    revokeOnly: true,
    externalId: hiddenAddress,
    displayName: hiddenName,
  } as const;
  const data: Pick<ConnectionsData, 'userId' | 'identities' | 'sharedIdentities'> = {
    userId: 'fixture-user',
    identities: [
      {
        id: 'login',
        source: 'supabase',
        kind: 'oauth',
        provider: 'google',
        externalId: 'login@example.test',
        displayName: null,
        verifiedAt: null,
      },
    ],
    sharedIdentities: [revokeOnly],
  };
  // Only the page is mounted, so the fixture supplies the data it consumes.
  const view = render(Connections, { props: { data: data as ConnectionsData } });
  expect(view.getByText('Inbox access unavailable')).toBeTruthy();
  expect(view.getByText('login@example.test')).toBeTruthy();
  expect(view.queryByText(hiddenAddress)).toBeNull();
  expect(view.queryByText(hiddenName)).toBeNull();
  expect(view.queryByRole('button', { name: 'Add to feed' })).toBeNull();
  expect(
    view.queryByText('Business accounts you can add to your feed (emails & events).'),
  ).toBeNull();
  expect(fetch).not.toHaveBeenCalled();

  await fireEvent.click(view.getByRole('button', { name: 'Remove from feed' }));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `/api/shared-identities/paused?organizationId=${revokeOnly.organizationId}`,
    {
      method: 'DELETE',
    },
  );

  await view.rerender({
    data: {
      ...(data as ConnectionsData),
      sharedIdentities: [
        { ...revokeOnly, organizationId: 'bbbbbbbb-0000-0000-0000-000000000002' },
        {
          identityId: 'other',
          provider: 'outlook',
          externalId: 'other@example.test',
          displayName: 'Other inbox',
          ownerProfileId: 'fixture-owner',
          ownerName: null,
          organizationId: 'fixture-org',
          subscribed: false,
        },
      ],
    },
  });
  expect(view.getByText('Other inbox')).toBeTruthy();
  expect(view.queryByText(hiddenAddress)).toBeNull();
  await fireEvent.click(view.getByRole('button', { name: 'Remove from feed' }));
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/shared-identities/paused?organizationId=bbbbbbbb-0000-0000-0000-000000000002',
    { method: 'DELETE' },
  );
  await fireEvent.click(view.getByRole('button', { name: 'Add to feed' }));
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/shared-identities',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ identityId: 'other' }) }),
  );
});

it('keeps the opaque admin unshare control retryable after cleanup fails', async () => {
  let cleanupAttempts = 0;
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/users') {
      return Response.json({
        users: [
          {
            id: 'owner',
            displayName: 'Service profile',
            email: 'profile@example.test',
            accountType: 'service',
          },
        ],
      });
    }
    if (path === '/api/shared-identities/manage?profileId=owner') {
      return Response.json({
        identities: [
          {
            id: 'paused',
            shareable: true,
            revokeOnly: true,
            externalId: hiddenAddress,
            displayName: hiddenName,
          },
          { id: 'other', provider: 'outlook', externalId: 'other@example.test', shareable: false },
        ],
      });
    }
    if (path === '/api/shared-identities/manage' && options?.method === 'POST') {
      cleanupAttempts += 1;
      return cleanupAttempts === 1
        ? Response.json({ message: 'Sharing update failed' }, { status: 400 })
        : Response.json({});
    }
    throw new Error(`Unexpected fixture request to ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const view = render(SharedAccountsPanel);
  await fireEvent.click(await view.findByRole('button', { name: 'Manage shared identities' }));
  expect(await view.findByText('Inbox access unavailable')).toBeTruthy();
  expect(view.queryByText(hiddenAddress)).toBeNull();
  expect(view.queryByText(hiddenName)).toBeNull();
  expect(view.getAllByRole('checkbox')).toHaveLength(1);
  expect(view.getByRole('checkbox', { name: 'outlook other@example.test' })).toBeTruthy();

  const revoke = view.getByRole('button', { name: 'Revoke sharing' });
  await fireEvent.click(revoke);
  await waitFor(() => {
    expect(cleanupAttempts).toBe(1);
    expect(revoke.hasAttribute('disabled')).toBe(false);
  });
  expect(view.getByText('Inbox access unavailable')).toBeTruthy();
  await fireEvent.click(revoke);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/shared-identities/manage',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ kind: 'shareable', identityId: 'paused', shareable: false }),
    }),
  );
  await waitFor(() => expect(view.queryByText('Inbox access unavailable')).toBeNull());
});

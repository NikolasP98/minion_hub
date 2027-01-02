// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { invalidate } from '$app/navigation';
import { MEMBER_ROLE_NEEDED, MEMBER_SESSIONS_NOT_ENDED } from '$lib/api/member-access';
import MemberAccessControls from './MemberAccessControls.svelte';

vi.mock('$app/navigation', () => ({ invalidate: vi.fn() }));
vi.mock('$lib/components/ui', async () => ({
  Button: (await import('@minion-stack/ui')).Button,
  Popover: (await import('$lib/components/ui/Popover.svelte')).default,
  iconSizes: { xs: 12 },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the saved role removal visible and shows the session error', async () => {
  const message = 'The access change was saved, but the member’s sessions could not be ended.';
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ code: MEMBER_SESSIONS_NOT_ENDED, message }, { status: 500 }),
      ),
  );
  const onChange = vi.fn();
  const onError = vi.fn();
  const view = render(MemberAccessControls, {
    userId: 'member',
    platformRole: 'user',
    memberRoles: ['staff'],
    rbacRoles: [{ key: 'staff', name: 'Staff', rank: 40, description: null }],
    ownerCount: 1,
    onChange,
    onError,
  });

  await fireEvent.click(view.getByRole('button', { name: 'Remove Staff' }));

  await waitFor(() => expect(onError).toHaveBeenCalledWith(message));
  expect(onChange.mock.calls).toEqual([[[]]]);
  expect(invalidate).toHaveBeenCalledWith('settings:team');
});

it('puts a refused role back and says to give another role first', async () => {
  const message = 'Give this person another role first, then remove this one.';
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(Response.json({ code: MEMBER_ROLE_NEEDED, message }, { status: 400 })),
  );
  const onChange = vi.fn();
  const onError = vi.fn();
  const view = render(MemberAccessControls, {
    userId: 'member',
    platformRole: 'user',
    memberRoles: ['owner'],
    rbacRoles: [{ key: 'owner', name: 'Owner', rank: 100, description: null }],
    ownerCount: 2,
    onChange,
    onError,
  });

  await fireEvent.click(view.getByRole('button', { name: 'Remove Owner' }));

  await waitFor(() => expect(onError).toHaveBeenCalledWith(message));
  expect(onChange.mock.calls).toEqual([[[]], [['owner']]]);
});

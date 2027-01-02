// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { MEMBER_ROLE_NEEDED } from '$lib/api/member-access';
import { toastError } from '$lib/state/ui/toast.svelte';
import TeamTab from './TeamTab.svelte';

vi.mock('$app/navigation', () => ({ invalidate: vi.fn(), goto: vi.fn() }));
vi.mock('$app/environment', () => ({ browser: true, dev: true, building: false }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$lib/state/ui/toast.svelte', () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps the list on screen when a role cannot be taken away', async () => {
  // Happy DOM has no layout; the table draws only rows that have a height.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(480);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  const message = 'Give this person another role first, then remove this one.';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: unknown, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Response.json({ code: MEMBER_ROLE_NEEDED, message }, { status: 400 })
        : Response.json({ links: [], users: [], identities: [] }),
    ),
  );
  const view = render(TeamTab, {
    initialUsers: [
      {
        id: 'member',
        email: 'member@example.test',
        displayName: 'Member',
        role: 'user',
        alias: null,
        memberRoles: ['staff'],
        createdAt: null,
      },
    ],
    rbacRoles: [{ key: 'staff', name: 'Staff', rank: 40, description: null }],
  });

  await fireEvent.click(await view.findByRole('button', { name: 'Remove Staff' }));

  await waitFor(() => expect(toastError).toHaveBeenCalledWith(message));
  expect(view.getByRole('button', { name: 'Remove Staff' })).toBeTruthy();
});

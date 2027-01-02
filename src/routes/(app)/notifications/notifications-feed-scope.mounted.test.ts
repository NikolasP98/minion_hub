// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import Page from './+page.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function item(id: string, title: string) {
  return {
    id,
    scope: 'org',
    kind: 'org.notice',
    severity: 'info',
    title,
    body: null,
    href: null,
    createdAt: new Date('2026-12-31T00:00:00Z'),
    resolvedAt: null,
    readAt: null,
    dismissedAt: null,
  };
}

function data(orgId: string, inboxItems: ReturnType<typeof item>[], actorId = 'member-a') {
  return {
    user: { id: actorId, supabaseId: actorId, role: 'user' },
    activeOrgId: orgId,
    requests: [],
    pulseProposals: [],
    inboxItems,
  };
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((yes) => (resolve = yes));
  return { promise, resolve };
}

async function finishResponse(pending: ReturnType<typeof deferredResponse>, body: object) {
  pending.resolve(new Response(JSON.stringify(body), { status: 200 }));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await tick();
}

describe('Notifications current server feed', () => {
  it('keeps successful per-reader read and dismiss changes on the current feed', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ids: ['a'], joinRequests: 0, inbox: 0, pulse: 0 }), {
          status: 200,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const current = data('org-a', [item('a', 'Current permitted notice')]);
    const view = render(Page, { data: current } as never);

    await fireEvent.click(view.getByRole('button', { name: 'Mark read' }));
    await waitFor(() => expect(view.queryByRole('button', { name: 'Mark read' })).toBeNull());
    await view.rerender({ data: current } as never);
    expect(view.queryByRole('button', { name: 'Mark read' })).toBeNull();

    await fireEvent.click(view.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(view.queryByText('Current permitted notice')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/inbox/a/read', { method: 'POST' });
    expect(fetchMock).toHaveBeenCalledWith('/api/inbox/a/dismiss', { method: 'POST' });
  });

  it.each(['read', 'dismiss'] as const)(
    'does not present a rejected %s action as successful',
    async (action) => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 404 }));
      vi.stubGlobal('fetch', fetchMock);
      const view = render(Page, {
        data: data('org-a', [item('a', 'Current notice with rejected action')]),
      } as never);

      await fireEvent.click(
        view.getByRole('button', { name: action === 'read' ? 'Mark read' : 'Dismiss' }),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await tick();

      expect(view.getByText('Current notice with rejected action')).toBeTruthy();
      expect(view.getByRole('button', { name: 'Mark read' })).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledWith(`/api/inbox/a/${action}`, { method: 'POST' });
    },
  );

  it('replaces displayed rows when the org picker reloads the current page data', async () => {
    const view = render(Page, {
      data: data('org-a', [item('a', 'Only organization A')]),
    } as never);
    expect(view.getByText('Only organization A')).toBeTruthy();

    await view.rerender({
      data: data('org-b', [item('b', 'Only organization B')]),
    } as never);

    await waitFor(() => expect(view.getByText('Only organization B')).toBeTruthy());
    expect(view.queryByText('Only organization A')).toBeNull();
  });

  it('drops a role-restricted row when fresh server data revokes its visibility', async () => {
    const ordinary = item('ordinary', 'Permitted organization notice');
    const view = render(Page, {
      data: data('org-a', [ordinary, item('restricted', 'Previously permitted role notice')]),
    } as never);
    expect(view.getByText('Previously permitted role notice')).toBeTruthy();

    await view.rerender({ data: data('org-a', [ordinary]) } as never);

    await waitFor(() => expect(view.queryByText('Previously permitted role notice')).toBeNull());
    expect(view.getByText('Permitted organization notice')).toBeTruthy();
  });

  it('does not restore the previous org feed when an older refetch finishes late', async () => {
    const pending = deferredResponse();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pending.promise),
    );
    const view = render(Page, {
      data: data('org-a', [item('a', 'Old organization notice')]),
    } as never);
    await fireEvent.click(view.getByLabelText('Show resolved'));
    await view.rerender({
      data: data('org-b', [item('b', 'Current organization notice')]),
    } as never);

    await finishResponse(pending, { items: [item('a', 'Old organization notice')] });

    expect(view.getByText('Current organization notice')).toBeTruthy();
    expect(view.queryByText('Old organization notice')).toBeNull();
  });

  it.each(['read', 'dismiss'] as const)(
    'does not apply the previous reader %s result to the current reader',
    async (action) => {
      const pending = deferredResponse();
      vi.stubGlobal(
        'fetch',
        vi.fn(() => pending.promise),
      );
      const view = render(Page, {
        data: data('org-a', [item('shared-global-id', 'Previous reader notice')]),
      } as never);
      await fireEvent.click(
        view.getByRole('button', { name: action === 'read' ? 'Mark read' : 'Dismiss' }),
      );
      await view.rerender({
        data: data('org-a', [item('shared-global-id', 'Current reader notice')], 'member-b'),
      } as never);

      await finishResponse(pending, { ids: ['shared-global-id'] });

      expect(view.getByText('Current reader notice')).toBeTruthy();
      expect(view.getByRole('button', { name: 'Mark read' })).toBeTruthy();
      expect(view.queryByText('Previous reader notice')).toBeNull();
    },
  );
});

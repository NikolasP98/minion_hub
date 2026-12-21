// @vitest-environment happy-dom
import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import FollowUpPanel from './FollowUpPanel.svelte';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';

afterEach(() => {
  pluginNavState.off = null;
  vi.unstubAllGlobals();
});

it('W0-6 stops an existing Off follow-up with no channel account picker', async () => {
  pluginNavState.off = ['whatsapp'];
  let enabled = true;
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') enabled = false;
    return Response.json({
      followUp: null,
      accounts: [],
      pluginOffFollowUp: { enabled, stillSends: enabled },
      rows: [],
      counts: { sent: 1, failed: 0, skipped: 0 },
    });
  });
  vi.stubGlobal('fetch', fetch);
  const view = render(FollowUpPanel, {
    canManage: true,
    door: {
      id: 'synthetic-door',
      orgId: 'synthetic-org',
      kind: 'form',
      slug: 'synthetic',
      title: 'Synthetic door',
      description: null,
      active: true,
      config: {},
      followUp: null,
      createdAt: '',
      updatedAt: '',
    },
  });
  expect(await view.findByText('Still sends on WhatsApp (plugin off)')).toBeTruthy();
  expect(view.queryByRole('combobox')).toBeNull();
  await fireEvent.click(view.getByRole('button', { name: 'Turn off' }));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        method: 'PUT',
        body: '{"enabled":false}',
      }),
    ),
  );
  expect(await view.findByText('Off. Its channel is turned off.')).toBeTruthy();
});

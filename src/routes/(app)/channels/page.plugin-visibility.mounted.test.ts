// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pluginNavState, resetPluginNav, seedPluginNav } from '$lib/state/plugin-nav.svelte';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/access/premium', () => ({ hasFeature: () => true }));
vi.mock('$lib/access/can.svelte', () => ({ canViewPath: () => true }));
vi.mock('$lib/services/gateway/platform-admin-methods', () => ({
  adminOnlyPageHidden: () => false,
}));

import ChannelsPage from './+page.svelte';

const scope = { orgId: 'org-a', buildChannel: 'dev' as const, gatewayId: 'gateway-a' };
const audience = { crmView: true, simulation: false };
const cards = [
  { pluginId: 'whatsapp', title: 'WhatsApp', description: '' },
  { pluginId: 'telegram', title: 'Telegram', description: '' },
  { pluginId: 'gmail', title: 'Gmail', description: '' },
];

afterEach(() => {
  cleanup();
  resetPluginNav();
});

describe('live channel cards (Spec 208 W0-8)', () => {
  it('withdraws and restores an already-mounted WhatsApp card, preserving Telegram and Gmail', async () => {
    seedPluginNav(scope, [], audience);
    render(ChannelsPage, {
      props: { data: { channels: cards, pluginInventoryScope: scope } as never },
    });
    expect(screen.getByRole('link', { name: /WhatsApp/ })).toBeVisible();
    pluginNavState.off = ['whatsapp'];
    await tick();
    expect(screen.queryByRole('link', { name: /WhatsApp/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Telegram/ })).toBeVisible();
    expect(screen.getByRole('link', { name: /Gmail/ })).toBeVisible();
    pluginNavState.off = [];
    await tick();
    expect(screen.getByRole('link', { name: /WhatsApp/ })).toBeVisible();
  });
});

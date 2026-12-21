// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { configState } from '$lib/state/config/config.svelte';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import ChannelSetupWizard from './ChannelSetupWizard.svelte';

const { rpc, loadBaseHash } = vi.hoisted(() => ({ rpc: vi.fn(), loadBaseHash: vi.fn() }));
vi.mock('$lib/services/gateway.svelte', async (actual) => ({
  ...(await actual<typeof import('$lib/services/gateway.svelte')>()),
  sendRequest: rpc,
}));
vi.mock('$lib/state/config/config.svelte', async (actual) => ({
  ...(await actual<typeof import('$lib/state/config/config.svelte')>()),
  loadBaseHash,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  pluginNavState.off = null;
  configState.baseHash = '';
});

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

it.each(['same account', 'replacement attempt'] as const)(
  'N2 binds assignment to the first verified account after a failed patch (%s)',
  async (scenario) => {
    pluginNavState.off = [];
    configState.baseHash = 'fixture-hash';
    loadBaseHash.mockResolvedValue('fixture-hash');
    const held = Promise.withResolvers<void>();
    const creates: unknown[] = [];
    const patches: unknown[] = [];
    const assignments: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, request?: RequestInit) => {
        if (request?.method === 'POST') {
          creates.push(JSON.parse(String(request.body)));
          return Response.json({ ok: true, id: 'fixture-original-row' });
        }
        assignments.push(url);
        return Response.json({ assignments: [] });
      }),
    );
    rpc.mockImplementation(async (method: string, payload: { token?: string; raw?: string }) => {
      if (method === 'channels.telegram.validateToken') {
        const id = payload.token === 'fixture-first-token' ? 101 : 202;
        return { ok: true, bot: { id, username: 'fixture_bot_' + id, firstName: 'Fixture' } };
      }
      expect(method).toBe('config.patch');
      patches.push(JSON.parse(payload.raw!));
      if (patches.length === 1) await held.promise;
    });

    render(ChannelSetupWizard, {
      channelType: 'telegram',
      serverId: 'fixture-server',
      onclose: vi.fn(),
    });
    async function verify(token: string) {
      await fireEvent.input(screen.getByPlaceholderText('Token'), { target: { value: token } });
      await fireEvent.click(button(m.channelWizard_verifyToken()));
      await fireEvent.click(await screen.findByRole('button', { name: m.channelWizard_next() }));
    }
    await verify('fixture-first-token');
    await fireEvent.click(button(m.channelWizard_next()));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(button(m.channelWizard_back()).disabled).toBe(true);
    held.reject(new Error('synthetic patch rejected'));
    await waitFor(() => expect(button(m.channelWizard_next()).disabled).toBe(false));
    if (scenario === 'replacement attempt') {
      const back = screen.queryByRole('button', {
        name: m.channelWizard_back(),
      });
      if (back instanceof HTMLButtonElement && !back.disabled) {
        await fireEvent.click(back);
        await fireEvent.click(button(m.channelWizard_retry()));
        await verify('fixture-replacement-token');
      }
    }
    await fireEvent.click(button(m.channelWizard_next()));
    await tick();
    await waitFor(() =>
      expect(assignments).toEqual([
        '/api/servers/fixture-server/channels/fixture-original-row/assignments',
      ]),
    );
    expect(creates).toEqual([expect.objectContaining({ accountId: '101' })]);
    expect(patches).toHaveLength(2);
    expect(patches[1]).toEqual(patches[0]);
  },
);

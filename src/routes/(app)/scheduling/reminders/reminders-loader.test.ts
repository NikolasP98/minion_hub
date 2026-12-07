import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orgVisible } from '$server/services/crm-channels.service';
import { runWithBuildChannel } from '$server/gateway-channel';
import { load } from './+page.server';

const h = vi.hoisted(() => ({
  datasetCtx: vi.fn(),
  gateway: vi.fn(),
  call: vi.fn(),
}));
vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: h.datasetCtx,
  isDenied: (ctx: object) => 'denied' in ctx,
}));
vi.mock('$lib/server/gateway-rpc', () => ({ resolveOrgGatewayRpc: h.gateway }));
vi.mock('$server/services/reminder-config.service', () => ({
  getReminderConfig: async () => null,
}));
vi.mock('$server/services/reminders.service', () => ({ getReminderActivity: async () => null }));

const event = { locals: {}, depends: vi.fn() } as unknown as Parameters<typeof load>[0];

beforeEach(() => {
  vi.resetAllMocks();
  h.datasetCtx.mockResolvedValue({ tenantId: 'faces' });
  h.gateway.mockResolvedValue({ gatewayId: 'faces-prd', call: h.call });
  h.call.mockResolvedValue({
    channelAccounts: {
      whatsapp: [
        { accountId: 'acct-official', name: 'Official', orgIds: ['faces'] },
        { accountId: 'acct-untagged', name: 'PANIK', orgIds: [] },
        { accountId: 'default', orgIds: ['other-org'] },
        { accountId: 'acct-missing-tag', name: 'Untagged' },
        { accountId: 'acct-unpaired', orgIds: ['faces'], linked: false },
      ],
      telegram: [{ accountId: 'foreign-bot', orgIds: ['other-org'] }],
    },
    channelDefaultAccountId: { whatsapp: 'default', telegram: 'foreign-bot' },
  });
});

describe('Reminders organization sender catalog', () => {
  it('requires positive ownership for a client org', () => {
    expect(orgVisible([], 'faces')).toBe(false);
    expect(orgVisible(undefined, 'faces')).toBe(false);
    expect(orgVisible(['other-org'], 'faces')).toBe(false);
    expect(orgVisible(['faces'], 'faces')).toBe(true);
    expect(orgVisible([], undefined)).toBe(true);
  });

  it('loads only the org’s accounts from its production gateway, without exposing hidden identities', async () => {
    const result = await runWithBuildChannel('dev', () => load(event));
    expect(h.gateway).toHaveBeenCalledWith('faces', 'prd');
    expect(h.call).toHaveBeenCalledWith('channels.status', {}, { timeoutMs: 2500 });
    expect(result).toMatchObject({
      scheduling: {
        channelsChecked: true,
        hasUntaggedAccounts: true,
        channels: [
          { accountId: 'acct-official', name: 'Official' },
          { accountId: 'acct-unpaired', linked: false },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/PANIK|foreign-bot|acct-untagged|acct-missing-tag/);
  });

  it('reports a missing gateway as unchecked without returning another org’s accounts', async () => {
    h.gateway.mockRejectedValue(new Error('No assigned gateway'));
    expect(await load(event)).toMatchObject({
      scheduling: { channels: [], hasUntaggedAccounts: false, channelsChecked: false },
    });
    expect(h.call).not.toHaveBeenCalled();
  });

  it('does not disclose account metadata without the channels view capability', async () => {
    h.datasetCtx
      .mockResolvedValueOnce({ tenantId: 'faces' })
      .mockResolvedValueOnce({ denied: 'channels' });
    expect(await load(event)).toMatchObject({
      scheduling: { channels: [], hasUntaggedAccounts: false, channelsChecked: null },
    });
    expect(h.gateway).not.toHaveBeenCalled();
  });
});

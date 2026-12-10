import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithBuildChannel } from '$server/gateway-channel';

const resolveWhatsAppPageTarget = vi.fn();
vi.mock('$server/auth/dataset-ctx', () => ({
  requireDataset: async () => ({ db: {}, tenantId: 'org-1', profileId: 'prof-1' }),
}));
vi.mock('$server/services/whatsapp-page.service', () => ({ resolveWhatsAppPageTarget }));

const { load } = await import('./+page.server');

const run = (query = '') =>
  load({ locals: {}, url: new URL(`http://localhost/channels/whatsapp${query}`) } as never);

beforeEach(() => resolveWhatsAppPageTarget.mockReset());

describe('/channels/whatsapp load (spec 168 FR-01)', () => {
  it('answers 404 when the plugin is switched off for the gateway (SC-01a)', async () => {
    resolveWhatsAppPageTarget.mockResolvedValue({
      status: 'plugin_disabled',
      gateway: { channel: 'prd', label: 'Production gateway' },
    });
    await expect(run()).rejects.toMatchObject({ status: 404 });
  });

  it('with no gateway returns gateway null and the build channel, so the page can say which', async () => {
    resolveWhatsAppPageTarget.mockResolvedValue({ status: 'no_gateway', gateway: null });
    expect(await runWithBuildChannel('dev', () => run())).toEqual({
      channel: 'dev',
      gateway: null,
      selection: { accountId: null, chatId: null },
    });
  });

  it('returns the gateway label and the URL selection, and nothing else', async () => {
    resolveWhatsAppPageTarget.mockResolvedValue({
      status: 'ok',
      gateway: { channel: 'prd', label: 'Production gateway' },
      rpc: { gatewayId: 'gw', serverId: 'srv', call: vi.fn() },
    });
    expect(await run('?account=51900000663&chat=%2B51911111111')).toEqual({
      channel: 'prd',
      gateway: { channel: 'prd', label: 'Production gateway' },
      selection: { accountId: '51900000663', chatId: '+51911111111' },
    });
  });
});

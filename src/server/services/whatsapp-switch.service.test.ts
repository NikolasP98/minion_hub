import { beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = { db: {}, tenantId: 'org-1' };
const calls = vi.hoisted(() => ({
  target: vi.fn(),
  core: vi.fn(),
  off: vi.fn(),
  channel: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: calls.core }));
vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'user-1' }) }));
vi.mock('./whatsapp-page.service', () => ({ resolveWhatsAppPageTarget: calls.target }));
vi.mock('./plugin-org.service', () => ({ isPluginDisabledForOrg: calls.off }));
vi.mock('./channel.service', () => ({ getChannel: calls.channel }));

const svc = await import('./whatsapp-switch.service');
const { GET } = await import('../../routes/api/plugins/whatsapp-switch/+server');
const readSwitch = (locals: App.Locals) =>
  GET({
    locals,
    url: new URL('http://localhost/api/plugins/whatsapp-switch'),
  } as Parameters<typeof GET>[0]);

beforeEach(() => {
  vi.clearAllMocks();
  calls.core.mockResolvedValue(ctx);
});

describe('the organisation WhatsApp switch (spec 168 owner rule)', () => {
  it('is off only when the build-channel gateway row says plugin_disabled', async () => {
    calls.target.mockResolvedValue({ status: 'plugin_disabled', gateway: {} });
    expect(await svc.whatsAppEnabledFor({} as App.Locals)).toBe(false);
    expect(await svc.hiddenChannelsFor({} as App.Locals)).toEqual(['whatsapp']);
    await expect(svc.requireWhatsAppEnabled({} as App.Locals)).rejects.toMatchObject({
      status: 404,
    });
    expect(calls.target).toHaveBeenCalledWith(ctx);

    // Absent row and no gateway both read as on: the switch's own default.
    for (const status of ['ok', 'no_gateway']) {
      calls.target.mockResolvedValue({ status, gateway: null });
      expect(await svc.whatsAppEnabledFor({} as App.Locals)).toBe(true);
      expect(await svc.hiddenChannelsFor({} as App.Locals)).toEqual([]);
    }
  });

  it('no organisation reads as on and asks nothing', async () => {
    calls.core.mockResolvedValue(null);
    expect(await svc.whatsAppEnabledFor({} as App.Locals)).toBe(true);
    expect(calls.target).not.toHaveBeenCalled();
  });

  it('a gateway-scoped route reads the row for that gateway', async () => {
    calls.off.mockResolvedValue(true);
    expect(await svc.whatsAppOffOnGateway({ ...ctx, gatewayId: 'gw-dev' } as never)).toBe(true);
    expect(calls.off).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayId: 'gw-dev' }),
      'gw-dev',
      'whatsapp',
    );
  });

  it('GET /api/plugins/whatsapp-switch answers the switch, never cached', async () => {
    calls.target.mockResolvedValue({ status: 'plugin_disabled', gateway: {} });
    const res = await readSwitch({});
    expect(await res.json()).toEqual({ enabled: false });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('GET answers a CRM viewer without Settings only the acting org snapshot', async () => {
    calls.target.mockResolvedValue({ status: 'plugin_disabled', gateway: { id: 'gw-1' } });
    const member: App.Locals = {
      user: {
        id: 'u-crm',
        role: 'user',
        supabaseId: 'p-crm',
        email: 'crm@qa.example',
        displayName: null,
      },
    };
    const res = await readSwitch(member);
    expect(res.status).toBe(200);
    // Nothing about the gateway or other plugins leaves the route.
    expect(await res.json()).toEqual({ enabled: false });
    expect(calls.core).toHaveBeenCalledWith(member);
    expect(calls.target).toHaveBeenCalledWith(ctx);
  });
});

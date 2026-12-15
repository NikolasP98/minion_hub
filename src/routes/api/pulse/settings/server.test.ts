import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  on: false,
  stored: {
    channels: ['whatsapp', 'telegram'],
    watch: { email: true, whatsapp: true, calendar: false },
  },
  save: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ requireCoreCtx: async () => ({ tenantId: 'org' }) }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));
vi.mock('$server/services/whatsapp-switch.service', () => ({
  whatsAppEnabledForCtx: async () => state.on,
}));
vi.mock('$server/services/pulse.service', async (original) => ({
  ...(await original<typeof import('$server/services/pulse.service')>()),
  getSettings: async () => state.stored,
  saveSettings: state.save,
}));
import { GET, POST } from './+server';

const read = { locals: {} } as Parameters<typeof GET>[0];
function write(body: unknown) {
  return POST({
    ...read,
    request: new Request('http://localhost/api/pulse/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

beforeEach(() => {
  state.on = false;
  state.save.mockReset();
});

it('hides Off Pulse settings and preserves them when another channel is saved', async () => {
  expect(await (await GET(read)).json()).toEqual({
    channels: ['telegram'],
    watch: { email: true, whatsapp: false, calendar: false },
  });
  const updated = await write({ channels: ['email'], watch: { email: false, calendar: true } });
  expect(updated.status).toBe(200);
  expect(state.save).toHaveBeenCalledWith(
    { tenantId: 'org' },
    { channels: ['email', 'whatsapp'], watch: { email: false, whatsapp: true, calendar: true } },
  );
  await expect(
    write({ watch: { email: false, whatsapp: false, calendar: true } }),
  ).rejects.toMatchObject({
    status: 404,
  });
  expect(state.save).toHaveBeenCalledTimes(1);
  state.on = true;
  expect(await (await GET(read)).json()).toEqual(state.stored);
});

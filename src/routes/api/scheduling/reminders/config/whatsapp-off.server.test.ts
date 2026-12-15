import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  on: false,
  stored: { channel: 'whatsapp', accountId: 'saved-number', channels: [] },
  save: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ({ tenantId: 'org' }) }));
vi.mock('$server/auth/scheduling-read', () => ({
  requireSchedulingRead: async () => ({ tenantId: 'org' }),
}));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: async () => {} }));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => true }));
vi.mock('$server/services/whatsapp-switch.service', () => ({
  whatsAppEnabledForCtx: async () => state.on,
}));
vi.mock('$server/services/reminder-config.service', async (original) => ({
  ...(await original<typeof import('$server/services/reminder-config.service')>()),
  getReminderConfig: async () => state.stored,
  saveReminderConfig: state.save,
}));
import { GET, PUT } from './+server';

const read = { locals: {} } as Parameters<typeof GET>[0];
function write(body: unknown) {
  return PUT({
    ...read,
    request: new Request('http://localhost/api/scheduling/reminders/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

it('hides a legacy WhatsApp sender while preserving it on edits to visible senders', async () => {
  expect(await (await GET(read)).json()).toEqual({
    config: { channel: '', accountId: null, channels: [] },
  });
  const telegram = { channel: 'telegram', accountId: 'bot' };
  expect((await write({ channels: [telegram] })).status).toBe(200);
  expect(state.save).toHaveBeenCalledWith(
    { tenantId: 'org' },
    { channels: [telegram, { channel: 'whatsapp', accountId: 'saved-number' }] },
  );
  await expect(write({ accountId: 'another-number' })).rejects.toMatchObject({ status: 404 });
  expect(state.save).toHaveBeenCalledTimes(1);
  state.on = true;
  expect(await (await GET(read)).json()).toEqual({ config: state.stored });
});

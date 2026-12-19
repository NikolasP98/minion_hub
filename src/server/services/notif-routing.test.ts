import { beforeEach, describe, expect, it, vi } from 'vitest';
import { processOrgNotifications, registerNotifCandidateSource } from './notif.service';

const h = vi.hoisted(() => ({ send: vi.fn(), update: vi.fn() }));
const rule = {
  id: 'rule',
  triggerTable: 'fixture_source',
  condition: [],
  recipients: [{ type: 'static', value: 'fixture-recipient' }],
  template: 'Check {{name}}',
  channel: 'whatsapp',
  accountId: 'org-sender',
};
const tx = {
  select: () => ({ from: () => ({ where: async () => [rule] }) }),
  insert: () => ({
    values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ id: 'claimed' }] }) }),
  }),
  update: () => ({ set: (patch: object) => ({ where: async () => h.update(patch) }) }),
};
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, operation: (tx: unknown) => unknown) => operation(tx),
}));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCallForOrg: h.send }));

const ctx = { tenantId: 'org-a', db: null as never };

beforeEach(() => {
  h.send.mockReset().mockResolvedValue({});
  h.update.mockReset();
  registerNotifCandidateSource('fixture_source', async () => [{ id: 'entity', name: 'stock' }]);
});

describe('organization notifications', () => {
  it('sends from a worker through the rule organization’s production gateway', async () => {
    await expect(processOrgNotifications(ctx, new Date())).resolves.toMatchObject({ sent: 1 });
    expect(h.send).toHaveBeenCalledWith(
      'org-a',
      'channels.send',
      expect.objectContaining({ accountId: 'org-sender', text: 'Check stock' }),
      { channel: 'prd' },
    );
  });

  it('records failure when the org gateway is unavailable', async () => {
    h.send.mockRejectedValue(new Error('No assigned gateway'));
    await expect(processOrgNotifications(ctx, new Date())).resolves.toMatchObject({
      failed: 1,
      sent: 0,
    });
    expect(h.update).toHaveBeenCalledWith({ status: 'failed', error: 'No assigned gateway' });
  });
});

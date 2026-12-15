import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCoreCtx: vi.fn(),
  shouldMask: vi.fn(),
  updateContact: vi.fn(),
  hiddenChannels: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: mocks.getCoreCtx }));
vi.mock('$server/services/whatsapp-switch.service', () => ({
  hiddenChannelsFor: mocks.hiddenChannels,
}));
vi.mock('$server/services/rbac.service', () => ({
  ownerFilter: async () => undefined,
  shouldMaskSensitive: mocks.shouldMask,
}));
vi.mock('$server/services/crm-contacts.service', async () => {
  const { StaleWriteError } = await import('$server/services/errors');
  void StaleWriteError;
  return {
    getContact: vi.fn(),
    getContactTimeline: vi.fn(),
    getContactTags: vi.fn(),
    updateContact: mocks.updateContact,
  };
});

import { PATCH } from './+server';
import { StaleWriteError } from '$server/services/errors';

const patch = (body: unknown) =>
  PATCH({
    locals: {},
    params: { id: 'c1' },
    request: new Request('http://localhost/x', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as never);
const row = { id: 'c1', customFields: { instagram_handle: 'synthetic_123', distrito: 'x' } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCoreCtx.mockResolvedValue({ tenantId: 'org-1' });
  mocks.hiddenChannels.mockResolvedValue([]);
});

describe('PATCH /api/crm/contacts/[id] masked-field authority', () => {
  it.each([
    [true, false],
    [false, true],
  ])('masked=%s passes canWriteSensitiveFields=%s', async (masked, can) => {
    mocks.shouldMask.mockResolvedValue(masked);
    mocks.updateContact.mockResolvedValue(row);
    const res = await patch({ customFields: {}, canWriteSensitiveFields: true });
    expect(mocks.updateContact.mock.calls[0][4]).toEqual({ canWriteSensitiveFields: can });
    const { contact } = await res.json();
    expect(contact.customFields.instagram_handle).toBe(masked ? '••••••••_123' : 'synthetic_123');
  });
  it('refuses a phone from a restricted principal with 403 and writes nothing', async () => {
    mocks.shouldMask.mockResolvedValue(true);
    await expect(patch({ phone: '999111222' })).rejects.toMatchObject({
      status: 403,
      body: { message: 'sensitive_fields_restricted' },
    });
    expect(mocks.updateContact).not.toHaveBeenCalled();
  });
  it('a stale response never returns the raw masked value', async () => {
    mocks.shouldMask.mockResolvedValue(true);
    mocks.updateContact.mockRejectedValue(new StaleWriteError(row as never));
    const res = await patch({ expectedUpdatedAt: '2020-01-01T00:00:00Z' });
    expect(res.status).toBe(409);
    expect((await res.json()).current.customFields.instagram_handle).toBe('••••••••_123');
  });
  it.each([200, 409])(
    'omits stored Journey from a %s Off response and keeps contact phone',
    async (status) => {
      const saved = {
        id: 'c1',
        customFields: { telefono: '12025550190', _journey: [{ label: 'private' }] },
      };
      mocks.shouldMask.mockResolvedValue(false);
      mocks.hiddenChannels.mockResolvedValue(['whatsapp']);
      if (status === 409)
        mocks.updateContact.mockRejectedValueOnce(new StaleWriteError(saved as never));
      else mocks.updateContact.mockResolvedValueOnce(saved);

      const res = await patch({ displayName: 'Name' });
      expect(res.status).toBe(status);
      const result = await res.json();
      expect((status === 409 ? result.current : result.contact).customFields).toEqual({
        telefono: '12025550190',
      });
      expect(saved.customFields._journey).toHaveLength(1);
    },
  );
});

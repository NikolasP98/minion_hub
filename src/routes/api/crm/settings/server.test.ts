import { beforeEach, describe, expect, it, vi } from 'vitest';

const write = vi.hoisted(() => vi.fn(async (_ctx: unknown, text: string) => text.trim()));
const ctx = vi.hoisted(() => ({ value: { tenantId: 'org-1' } as unknown }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ctx.value }));
vi.mock('$server/services/crm-settings.service', () => ({ writeBusinessDescription: write }));

import { PUT } from './+server';
import { apiWriteCapability, buildCapabilities } from '$server/services/rbac.service';

const put = async (body: unknown) =>
  PUT({
    locals: {},
    request: new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }),
  } as never);

beforeEach(() => {
  write.mockClear();
  ctx.value = { tenantId: 'org-1' };
});

describe('PUT /api/crm/settings', () => {
  it("saves for the caller's own organization and answers the stored text", async () => {
    const res = await put({ businessDescription: ' a bakery ' });
    expect(await res.json()).toEqual({ businessDescription: 'a bakery' });
    expect(write).toHaveBeenCalledWith({ tenantId: 'org-1' }, ' a bakery ');
  });

  it('accepts exactly 200 characters', async () => {
    expect((await put({ businessDescription: 'x'.repeat(200) })).status).toBe(200);
  });

  it.each([
    ['201 characters', { businessDescription: 'x'.repeat(201) }],
    ['another organization in the body', { businessDescription: 'x', orgId: 'org-2' }],
    ['a missing text', {}],
    ['a non-text value', { businessDescription: 1 }],
  ])('refuses %s and writes nothing', async (_label, body) => {
    await expect(put(body)).rejects.toMatchObject({ status: 400 });
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a caller without an organization', async () => {
    ctx.value = null;
    await expect(put({ businessDescription: 'x' })).rejects.toMatchObject({ status: 401 });
  });

  it('sits behind the same permission as the other CRM settings: crm edit', () => {
    const gate = apiWriteCapability('/api/crm/settings', 'PUT')!;
    expect(gate).toEqual(apiWriteCapability('/api/crm/accounts', 'PATCH'));
    expect(buildCapabilities(['owner'], []).can(gate.module, gate.action)).toBe(true);
    expect(buildCapabilities(['viewer'], []).can(gate.module, gate.action)).toBe(false);
  });
});

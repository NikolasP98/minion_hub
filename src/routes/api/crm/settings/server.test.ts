import { beforeEach, describe, expect, it, vi } from 'vitest';

const write = vi.hoisted(() => vi.fn(async (_ctx: unknown, text: string) => text.trim()));
const ctx = vi.hoisted(() => ({ value: { tenantId: 'org-1' } as unknown }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ctx.value }));
vi.mock('$server/services/crm-settings.service', () => ({ writeBusinessDescription: write }));

import { PUT } from './+server';
import { runWithRequestCapabilities } from '$server/auth/effective-authority';
import {
  apiWriteCapability,
  buildCapabilities,
  type CapabilityOverrideRow,
} from '$server/services/rbac.service';

/** Calls the handler directly, as a request that skips the screen, with the real role check. */
const put = async (body: unknown, role = 'owner', rules: CapabilityOverrideRow[] = []) =>
  runWithRequestCapabilities(
    { orgId: 'org-1', profileId: 'p1', capabilities: buildCapabilities([role], rules) },
    async () =>
      PUT({
        locals: { user: { supabaseId: 'p1', role: 'user' }, tenantCtx: { tenantId: 'org-1' } },
        request: new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }),
      } as never),
  );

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

  it.each(['owner', 'admin'])('lets an %s save', async (role) => {
    expect((await put({ businessDescription: 'x' }, role)).status).toBe(200);
  });

  it.each(['manager', 'staff', 'viewer'])('refuses a %s and writes nothing', async (role) => {
    await expect(put({ businessDescription: 'x' }, role)).rejects.toMatchObject({ status: 403 });
    await expect(put({ businessDescription: '' }, role)).rejects.toMatchObject({ status: 403 });
    expect(write).not.toHaveBeenCalled();
  });

  it('lets the Administrator role of an organization with its own roles save', async () => {
    const rule = {
      role_key: 'custom-administrator',
      module: 'settings',
      can_view: true,
      can_manage: true,
    } as CapabilityOverrideRow;
    expect((await put({ businessDescription: 'x' }, 'custom-administrator', [rule])).status).toBe(
      200,
    );
  });

  it.each(['manager', 'staff'])('leaves the other CRM settings open to a %s', (role) => {
    const gate = apiWriteCapability('/api/crm/accounts', 'PATCH')!;
    expect(buildCapabilities([role], []).can(gate.module, gate.action)).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCoreCtx: vi.fn(),
  ownerFilter: vi.fn(),
  requireOrgCapability: vi.fn(),
  shouldMaskSensitive: vi.fn(),
  listAdultGuardianCandidates: vi.fn(),
  getContact: vi.fn(),
  addGuardian: vi.fn(),
  removeGuardian: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: mocks.getCoreCtx }));
vi.mock('$server/services/rbac.service', () => ({
  ownerFilter: mocks.ownerFilter,
  requireOrgCapability: mocks.requireOrgCapability,
  shouldMaskSensitive: mocks.shouldMaskSensitive,
}));
vi.mock('$server/services/crm-contacts.service', () => ({ getContact: mocks.getContact }));
vi.mock('$server/services/crm-guardians.service', () => ({
  addGuardian: mocks.addGuardian,
  removeGuardian: mocks.removeGuardian,
  listGuardians: vi.fn(),
  listAdultGuardianCandidates: mocks.listAdultGuardianCandidates,
  isGuardianEligibilityFailure: () => false,
}));

const WARD = '11111111-1111-4111-8111-111111111111';
const GUARDIAN = '22222222-2222-4222-8222-222222222222';
const ctx = { db: {}, tenantId: 'org-1' };

function request(body: unknown): Request {
  return new Request(`http://localhost/api/crm/contacts/${WARD}/guardians`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCoreCtx.mockResolvedValue(ctx);
  mocks.ownerFilter.mockResolvedValue(undefined);
  mocks.requireOrgCapability.mockResolvedValue(null);
  mocks.getContact.mockResolvedValue({ contact: { id: WARD } });
  mocks.addGuardian.mockResolvedValue(undefined);
  mocks.removeGuardian.mockResolvedValue(undefined);
  mocks.shouldMaskSensitive.mockResolvedValue(false);
  mocks.listAdultGuardianCandidates.mockResolvedValue([
    { id: GUARDIAN, displayName: 'Rosa Quispe', dob: '1980-04-12' },
  ]);
});

const getUrl = (query = '') =>
  new URL(`http://localhost/api/crm/contacts/${WARD}/guardians${query}`);

describe('POST /api/crm/contacts/[id]/guardians', () => {
  it('defaults to link and returns 201', async () => {
    const { POST } = await import('./+server');
    const response = await POST({
      locals: {},
      params: { id: WARD },
      request: request({ guardianContactId: GUARDIAN }),
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(201);
    expect(mocks.addGuardian).toHaveBeenCalledWith(ctx, WARD, GUARDIAN);
    expect(mocks.removeGuardian).not.toHaveBeenCalled();
  });

  it('dispatches remove through the edit-gated POST and returns 200', async () => {
    const { POST } = await import('./+server');
    const response = await POST({
      locals: {},
      params: { id: WARD },
      request: request({ guardianContactId: GUARDIAN, action: 'remove' }),
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(200);
    expect(mocks.removeGuardian).toHaveBeenCalledWith(ctx, WARD, GUARDIAN);
    expect(mocks.addGuardian).not.toHaveBeenCalled();
  });

  it('rejects an invalid route id before contact access', async () => {
    const { POST } = await import('./+server');
    await expect(
      POST({
        locals: {},
        params: { id: 'not-a-uuid' },
        request: request({ guardianContactId: GUARDIAN }),
      } as Parameters<typeof POST>[0]),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.getContact).not.toHaveBeenCalled();
  });

  it('rejects an invalid body without dispatching a mutation', async () => {
    const { POST } = await import('./+server');
    await expect(
      POST({
        locals: {},
        params: { id: WARD },
        request: request({ guardianContactId: 'not-a-uuid', action: 'remove' }),
      } as Parameters<typeof POST>[0]),
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.addGuardian).not.toHaveBeenCalled();
    expect(mocks.removeGuardian).not.toHaveBeenCalled();
  });

  it('denies callers without CRM edit before dispatching a mutation', async () => {
    mocks.requireOrgCapability.mockRejectedValueOnce(
      Object.assign(new Error('crm: edit required'), { status: 403 }),
    );
    const { POST } = await import('./+server');

    await expect(
      POST({
        locals: {},
        params: { id: WARD },
        request: request({ guardianContactId: GUARDIAN }),
      } as Parameters<typeof POST>[0]),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.requireOrgCapability).toHaveBeenCalledWith({}, 'crm', 'edit');
    expect(mocks.getContact).not.toHaveBeenCalled();
    expect(mocks.addGuardian).not.toHaveBeenCalled();
  });
});

describe('GET /api/crm/contacts/[id]/guardians', () => {
  it('denies callers without CRM view before reading the contact', async () => {
    mocks.requireOrgCapability.mockRejectedValueOnce(
      Object.assign(new Error('crm: view required'), { status: 403 }),
    );
    const { GET } = await import('./+server');

    await expect(
      GET({ locals: {}, params: { id: WARD }, url: getUrl() } as Parameters<typeof GET>[0]),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.requireOrgCapability).toHaveBeenCalledWith({}, 'crm', 'view');
    expect(mocks.getContact).not.toHaveBeenCalled();
  });
});

// Before: every contact page load sent every adult contact of the org, with
// date of birth, to any caller with CRM view, masked or not (production:
// ~2,366 rows per load, 9,894 loads 2026-10-12 → 2026-12-04). Now the picker
// asks for them, CRM edit is required, and a masked caller gets no birth date.
describe('GET /api/crm/contacts/[id]/guardians?candidates=1', () => {
  async function getCandidates() {
    const { GET } = await import('./+server');
    return GET({
      locals: {},
      params: { id: WARD },
      url: getUrl('?candidates=1'),
    } as Parameters<typeof GET>[0]);
  }

  it('denies a view-only caller with 403 before reading any contact', async () => {
    mocks.requireOrgCapability.mockImplementation(async (_l: unknown, _m: string, cap: string) => {
      if (cap === 'edit') throw Object.assign(new Error('crm: edit required'), { status: 403 });
      return null;
    });
    await expect(getCandidates()).rejects.toMatchObject({ status: 403 });
    expect(mocks.requireOrgCapability).toHaveBeenCalledWith({}, 'crm', 'edit');
    expect(mocks.getContact).not.toHaveBeenCalled();
    expect(mocks.listAdultGuardianCandidates).not.toHaveBeenCalled();
  });

  it('returns candidates with birth dates to an unmasked editor, in owner scope', async () => {
    mocks.ownerFilter.mockResolvedValue('owner-1');
    const response = await getCandidates();
    expect(await response.json()).toEqual({
      candidates: [{ id: GUARDIAN, displayName: 'Rosa Quispe', dob: '1980-04-12' }],
    });
    expect(mocks.listAdultGuardianCandidates).toHaveBeenCalledWith(ctx, WARD, 'owner-1');
    expect(mocks.shouldMaskSensitive).toHaveBeenCalledWith({}, 'crm');
  });

  it('omits birth dates for a masked editor', async () => {
    mocks.shouldMaskSensitive.mockResolvedValue(true);
    const body = await (await getCandidates()).json();
    expect(body).toEqual({ candidates: [{ id: GUARDIAN, displayName: 'Rosa Quispe', dob: null }] });
    expect(JSON.stringify(body)).not.toContain('1980');
  });

  it('404s when the ward contact is outside the caller scope', async () => {
    mocks.getContact.mockResolvedValue(null);
    await expect(getCandidates()).rejects.toMatchObject({ status: 404 });
    expect(mocks.listAdultGuardianCandidates).not.toHaveBeenCalled();
  });
});

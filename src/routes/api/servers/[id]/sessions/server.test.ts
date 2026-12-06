import { beforeEach, describe, expect, test, vi } from 'vitest';

// Spec 117 D8: a member lists only their assistant's stored sessions.
const mocks = vi.hoisted(() => ({
  listSessions: vi.fn(),
  upsertSession: vi.fn(),
  getBoundPersonalAssistant: vi.fn(),
  membership: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async () => ({ db: {}, tenantId: 'org-a' }),
}));
vi.mock('$server/services/session.service', () => ({
  listSessions: mocks.listSessions,
  upsertSession: mocks.upsertSession,
}));
vi.mock('$server/services/personal-agent.service', () => ({
  getBoundPersonalAssistant: mocks.getBoundPersonalAssistant,
}));

vi.mock('$server/services/canonical-directory.service', async (original) => ({
  ...(await original<typeof import('$server/services/canonical-directory.service')>()),
  loadCanonicalMembershipRole: mocks.membership,
}));

import { GET, POST } from './+server';

const admin = { id: 'admin-1', role: 'admin', supabaseId: 'p-admin' };
const member = { id: 'u-1', role: 'user', supabaseId: 'p-1' };
const rows = [
  { id: 's1', agentId: 'Personal-Legacy-ABC', sessionKey: 'agent:personal-legacy-abc:main' },
  { id: 's2', agentId: 'personal-other', sessionKey: 'agent:personal-other:main' },
  { id: 's3', agentId: 'main', sessionKey: 'agent:main:main' },
];

const event = (user: object) => ({ locals: { user }, params: { id: 'server-1' } }) as never;
const ids = async (res: Response) =>
  ((await res.json()) as { sessions: { id: string }[] }).sessions.map((s) => s.id);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.membership.mockResolvedValue('member');
  mocks.listSessions.mockResolvedValue(rows);
  mocks.getBoundPersonalAssistant.mockResolvedValue({
    agentId: 'personal-legacy-abc',
    gatewayId: 'gw-a',
  });
});

describe('GET /api/servers/[id]/sessions', () => {
  test('a platform admin lists every session', async () => {
    expect(await ids(await GET(event(admin)))).toEqual(['s1', 's2', 's3']);
    expect(mocks.getBoundPersonalAssistant).not.toHaveBeenCalled();
  });

  test('a member lists only their assistant sessions', async () => {
    mocks.listSessions.mockResolvedValue([rows[0]]);
    expect(await ids(await GET(event(member)))).toEqual(['s1']);
    expect(mocks.listSessions).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'org-a' }),
      'server-1',
      'personal-legacy-abc',
    );
    expect(mocks.getBoundPersonalAssistant).toHaveBeenCalledWith('p-1', 'org-a', 'server-1');
  });

  test('a member without an assistant lists nothing', async () => {
    mocks.getBoundPersonalAssistant.mockResolvedValue(null);
    expect(await ids(await GET(event(member)))).toEqual([]);
  });
});

describe('POST /api/servers/[id]/sessions', () => {
  const post = (user: object, body: object) =>
    POST({
      locals: { user },
      params: { id: 'server-1' },
      request: { json: async () => body },
    } as never);
  const own = { agentId: 'personal-legacy-abc', sessionKey: 'agent:personal-legacy-abc:main' };

  test('a member files a session under their own assistant', async () => {
    mocks.upsertSession.mockResolvedValue('s9');
    expect(await (await post(member, own)).json()).toEqual({ ok: true, id: 's9' });
  });

  test.each([
    { agentId: 'personal-other', sessionKey: 'agent:personal-other:main' },
    { agentId: 'personal-other', sessionKey: own.sessionKey },
    { agentId: own.agentId, sessionKey: 'agent:main:main' },
    {},
  ])('a member is refused %o and nothing is written', async (body) => {
    await expect(post(member, body)).rejects.toMatchObject({ status: 403 });
    expect(mocks.upsertSession).not.toHaveBeenCalled();
  });

  test('a platform admin files any session', async () => {
    mocks.upsertSession.mockResolvedValue('s9');
    expect((await post(admin, { agentId: 'main', sessionKey: 'agent:main:main' })).status).toBe(
      200,
    );
  });
});

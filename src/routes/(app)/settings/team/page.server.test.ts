import { beforeEach, expect, it, vi } from 'vitest';

const org = 'org-1';
const data = vi.hoisted(() => ({
  roles: new Map<string, string[]>(),
  policy: { roleModel: 'legacy', defaultRoleKey: null as string | null },
}));
vi.mock('$server/services/user.service', () => ({
  listUsers: async () =>
    ['owner', 'admin', 'member', 'assigned'].map((id) => ({
      id,
      role: 'user',
      organizations: [
        { id: 'org-2', name: 'Other', role: 'owner' },
        { id: org, name: 'One', role: id === 'assigned' ? 'owner' : id },
      ],
    })),
}));
vi.mock('$server/services/rbac.service', async (original) => ({
  ...(await original<typeof import('$server/services/rbac.service')>()),
  requireOrgCapability: async () => undefined,
  hasOrgCapability: async () => true,
  listRoleCatalog: async () => [],
  getOrgMemberRolesAll: async () => data.roles,
}));
vi.mock('$server/services/organization-role-policy', async (original) => ({
  ...(await original<typeof import('$server/services/organization-role-policy')>()),
  loadOrganizationRolePolicy: async () => data.policy,
}));
vi.mock('$server/services/join/requests.service', () => ({ listPendingRequests: async () => [] }));
vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async () => ({ tenantId: org }),
  isDenied: () => false,
}));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: async () => false }));

import { load as loadSettings } from './+page.server';
import { load as loadTeam } from '../../team/+page.server';

const event = {
  locals: { tenantCtx: { tenantId: org }, user: { supabaseId: 'owner' } },
  depends: () => undefined,
  parent: async () => ({ organizations: [], activeOrgId: org }),
} as never;
type Member = { id: string; memberRoles: string[] };
const shown = (rows: Member[]) => Object.fromEntries(rows.map((row) => [row.id, row.memberRoles]));
const settings = async () =>
  shown(((await loadSettings(event)) as unknown as { users: Member[] }).users);
const team = async () =>
  shown(
    ((await loadTeam(event)) as unknown as { scheduling: { members: Member[] } }).scheduling
      .members,
  );

beforeEach(() => {
  data.roles = new Map([['assigned', ['staff']]]);
  data.policy = { roleModel: 'legacy', defaultRoleKey: null };
});

it.each([
  ['settings', settings],
  ['team', team],
])('%s shows the role that counts for somebody without a Team role', async (_name, rows) => {
  expect(await rows()).toEqual({
    owner: ['owner'],
    admin: ['admin'],
    member: ['manager'],
    assigned: ['staff'],
  });
  data.policy = { roleModel: 'organization', defaultRoleKey: 'custom-x' };
  expect(await rows()).toEqual({ owner: [], admin: [], member: [], assigned: ['staff'] });
});

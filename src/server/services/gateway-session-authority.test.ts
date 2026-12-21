import { describe, expect, it, vi } from 'vitest';
import {
  certifySession,
  certifySessionGrant,
  revokeSessionAuthority,
  type AuthorityDependencies,
} from './gateway-session-authority.service';

const scope = {
  gatewayId: '30000000-0000-4000-8000-000000000001',
  environment: 'dev',
  ownerOrgId: '10000000-0000-4000-8000-000000000001',
  canonicalKey: 'offline-generation',
  requestId: 'offline-request',
  certificationReceipt: 'offline-evidence',
  provenance: ['fixture:offline'],
};
const cases = [
  {
    name: 'certifySession',
    mutate: certifySession,
    input: {
      ...scope,
      sessionId: 'offline-session',
      personalOwnerProfileId: null,
      storageDomainId: 'fixture-domain',
      storageIncarnation: 'fixture-boot',
      transcriptLocator: '/fixture/offline.jsonl',
      state: 'certified',
    },
  },
  {
    name: 'certifySessionGrant',
    mutate: certifySessionGrant,
    input: {
      ...scope,
      grantId: 'offline-grant',
      granteeOrgId: '10000000-0000-4000-8000-000000000002',
      subjectId: 'offline-subject',
      resourceType: 'session',
      actions: ['chat.history'],
      fields: ['text'],
      expiresAt: '2030-01-01T00:00:00Z',
    },
  },
  { name: 'revokeSessionAuthority', mutate: revokeSessionAuthority, input: scope },
];
const malformed: unknown[] = [
  'invalid',
  '',
  '-1',
  '+1',
  '01',
  '00',
  '1.0',
  '1e3',
  ' 1',
  '1 ',
  '0x10',
  '1_000',
  '9223372036854775808',
  '9'.repeat(200),
  1,
  null,
  {},
];

describe('dormant session generation boundary', () => {
  for (const { name, mutate, input } of cases) {
    it(`${name} returns invalid-input for every malformed generation before admission`, async () => {
      const deps: AuthorityDependencies = {
        schema: 'offline_only',
        transaction: vi.fn(async () => {
          throw new Error('Offline input must not open a transaction');
        }),
        readVerifiedHost: vi.fn(() => null),
        readLockedPolicy: vi.fn(async () => null),
      };
      for (const expectedGeneration of malformed) {
        await expect(mutate({}, { ...input, expectedGeneration }, deps)).resolves.toEqual({
          status: 'refused',
          code: 'invalid-input',
        });
      }
      expect(deps.transaction).not.toHaveBeenCalled();
      expect(deps.readVerifiedHost).not.toHaveBeenCalled();
      expect(deps.readLockedPolicy).not.toHaveBeenCalled();
      for (const expectedGeneration of ['0', '1', '9223372036854775807']) {
        await expect(mutate({}, { ...input, expectedGeneration }, deps)).resolves.toEqual({
          status: 'refused',
          code: 'inactive-certifier',
        });
      }
      expect(deps.transaction).not.toHaveBeenCalled();
    });
  }
});

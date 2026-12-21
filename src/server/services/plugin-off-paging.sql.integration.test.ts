import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PLUGINS_OFF_ORG, pluginProofChat } from '../../../scripts/qa/seed/plugin-off-ids';
import { validateQaDatabaseUrl } from '../../../scripts/qa/qa-database-guard';
import { PG_WIRE_OPTIONS } from '$server/db/pg-pool';

const h = vi.hoisted(() => ({ ready: false, requests: vi.fn() }));
const localDb =
  process.env.REQUIRE_QA_NATIVE_POSTGRES === '1' || process.env.SPEC_208_SEEDED_QA === '1'
    ? validateQaDatabaseUrl(process.env.HUB_TEST_DB_URL)
    : null;
let database: postgres.Sql;

vi.mock('$server/db/pg-pool', async (original) => ({
  ...(await original<typeof import('$server/db/pg-pool')>()),
  getPgClient: () => database,
  getRlsPgClient: () => database,
}));
vi.mock('$server/db/pg-client', async (original) => ({
  ...(await original<typeof import('$server/db/pg-client')>()),
  getCoreDb: () => ({ execute: h.requests }),
}));
vi.mock('./brain-corpus-jobs.service', () => ({ enqueueConversationBrainChanges: vi.fn() }));

import { listRecentConversations } from './messages.service';

describe.skipIf(!localDb)('T014 T028 W0-1 paging real seeded PostgreSQL rows', () => {
  beforeAll(() => {
    database = postgres(localDb!.href, { ...PG_WIRE_OPTIONS, max: 2 });
    h.requests.mockImplementation(async () => (h.ready ? [{ ready: 1 }] : []));
  });
  afterAll(async () => database?.end({ timeout: 3 }));

  it('returns two full distinct pages and the expected tail through the ledger and prepared-thread readers', async () => {
    const expected = Array.from({ length: 51 }, (_, index) =>
      pluginProofChat('off', 'telegram', index),
    );
    for (const prepared of [false, true]) {
      // Drive only the readiness decision. Both list branches use actual RLS SQL and fixture rows.
      h.ready = prepared;
      for (const offset of [0, 25, 50]) {
        const rows = await listRecentConversations(PLUGINS_OFF_ORG, 25, offset, {
          fresh: true,
          excludeChannels: ['whatsapp'],
        });
        expect(rows.map((row) => row.chatId)).toEqual(expected.slice(offset, offset + 25));
        expect(rows.every((row) => row.channel === 'telegram')).toBe(true);
        expect(
          rows.every((row) => (prepared ? row.unreadCount !== null : row.unreadCount === null)),
        ).toBe(true);
      }
    }
  });
});

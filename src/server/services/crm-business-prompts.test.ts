import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Builds the seven real CRM prompts with the model stubbed. `crm_settings` lives in an embedded
// Postgres holding BOTH organizations' rows and no RLS, so only the service's own org filter
// keeps them apart; every other query gets canned rows, picked by its SQL text.
const h = vi.hoisted(() => ({
  db: null as unknown,
  prompts: [] as string[],
  settingsDown: false,
  openTx: 0,
}));

const canned: [RegExp, unknown[]][] = [
  [/pending_days/, [{ id: 'm1', chat_id: 'ch', day: '2026-08-22', content: 'hola' }]],
  [/having bool_or/, [{ id: 'c1', bought: ['Plan anual'] }]],
  [/knowledge_chunks/, []],
  [
    /(?:from|join) messages_for_actions m/,
    [{ contact_id: 'c1', direction: 'inbound', content: 'hola', at: '2026-05-01T00:00:00Z' }],
  ],
  [/pg_try_advisory_xact_lock/, [{ locked: true }]],
];

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, fn: (tx: unknown) => unknown) => {
    // The production pool has one connection: a nested transaction waits on itself for ever.
    if (h.openTx > 0) throw new Error('nested withOrgCore');
    h.openTx++;
    try {
      return await fn({
        execute: async (q: SQL) => {
          const text = new PgDialect().sqlToQuery(q).sql;
          return canned.find(([re]) => re.test(text))?.[1] ?? [];
        },
        select: (...a: unknown[]) => {
          if (h.settingsDown) throw new Error('connection reset');
          return (h.db as { select: (...x: unknown[]) => unknown }).select(...a);
        },
      });
    } finally {
      h.openTx--;
    }
  },
}));

const model = vi.hoisted(() => async ({ prompt }: { prompt: string }) => {
  h.prompts.push(prompt);
  throw new Error('stub model'); // the prompt is all these tests need
});
vi.mock('ai', () => ({
  generateObject: model,
  generateText: model,
  NoObjectGeneratedError: { isInstance: () => true },
}));
vi.mock('$server/llm', () => ({ getOpenRouterModel: () => ({}) }));
vi.mock('$env/dynamic/private', () => ({ env: { OPENROUTER_API_KEY: 'k' } }));
vi.mock('./modules.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  bothEnabled: async () => true,
}));
vi.mock('./embeddings', () => ({
  embeddingsEnabled: () => true,
  embedText: async () => [0],
  embedTexts: async (t: string[]) => t.map(() => [0]),
  toVectorLiteral: () => '[0]',
}));
vi.mock('./crm-conversation-vectors.service', () => ({
  chunkConversation: () => ['hola'],
  convoKeyOf: () => 'k',
  loadRowsForConvos: async () => new Map([['k', []]]),
  syncConversationIndex: async () => ({
    synced: [{ channel: 'whatsapp', chatId: 'ch', dirty: true, analyzedAt: null }],
    total: 1,
  }),
}));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async (locals: { org: string }) => ({ tenantId: locals.org, db: {} }),
}));
vi.mock('$server/services/entitlements.service', () => ({ requireFeature: async () => {} }));
vi.mock('$server/services/tenant.service', () => ({
  getTenant: async () => ({ kind: 'business' }),
}));
vi.mock('$server/services/crm-contacts.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  distinctVisitDates: async () => 0,
  getContactTimeline: async () => [{ direction: 'inbound', body: 'hola' }],
  getTag: async () => ({ id: 't1', kind: 'ai', name: 'VIP', rule: { description: 'asks a lot' } }),
  getAiTagCandidates: async () => [{ contactId: 'c1', name: null, snippets: ['hola'] }],
  applyTagBulk: async () => 0,
}));

import type { CoreCtx } from '$server/auth/core-ctx';
import { analyzeJourney } from './crm-journey.service';
import { analyzeConversationsTick } from './crm-conversation-analysis.service';
import { scoreSentimentBatch } from './crm-insights.service';
import { buildWinIndex } from './crm-similarity.service';
import { buildRelationshipPrompt } from './crm-relationship-inference.service';
import { POST as reviewNames } from '../../routes/api/crm/cleanup/review/+server';
import { POST as analyzeFunnel } from '../../routes/api/crm/contacts/[id]/funnel/analyze/+server';
import { POST as evaluateTag } from '../../routes/api/crm/tags/[id]/evaluate/+server';

const ctx = (org: string) => ({ tenantId: org, db: {} }) as unknown as CoreCtx;
const event = (org: string) =>
  ({
    locals: { org },
    params: { id: 'x' },
    request: new Request('http://x', {
      method: 'POST',
      body: JSON.stringify({ items: [{ id: 'c1', current: 'ANA', proposed: 'Ana' }] }),
    }),
  }) as never;

const surfaces: [string, (org: string) => Promise<unknown>][] = [
  ['journey', (o) => analyzeJourney(ctx(o), 'c1')],
  ['conversation analysis', (o) => analyzeConversationsTick(ctx(o))],
  ['sentiment', (o) => scoreSentimentBatch(ctx(o))],
  ['winning conversations', (o) => buildWinIndex(ctx(o))],
  ['name review', async (o) => reviewNames(event(o))],
  ['funnel', async (o) => analyzeFunnel(event(o))],
  ['tag evaluation', async (o) => evaluateTag(event(o))],
];

const CLINIC = 'a Peruvian aesthetics clinic';
const SOFTWARE = 'a company that sells business software';
/** Words that only fit one kind of business, country or customer language. */
const CLINIC_WORDS =
  /clinic|aesthetic|peru|botox|procedure|treat(ed|ment)|patient|paciente|mostly spanish|most \w+ are spanish|operates in spanish/i;

async function promptFor(run: (org: string) => Promise<unknown>, org: string): Promise<string> {
  h.prompts = [];
  await run(org).catch(() => {});
  expect(h.prompts).toHaveLength(1);
  return h.prompts[0];
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.settingsDown = false;
});
beforeAll(async () => {
  const client = new PGlite();
  h.db = drizzle(client);
  await client.exec(`create table crm_settings (
    org_id text primary key, value jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now())`);
  await client.query(`insert into crm_settings (org_id, value) values ($1, $2), ($3, $4)`, [
    'org-clinic',
    JSON.stringify({ businessDescription: CLINIC }),
    'org-software',
    JSON.stringify({ businessDescription: SOFTWARE, accounts: [] }),
  ]);
});

describe.each(surfaces)('%s prompt', (_name, run) => {
  it("holds the caller organization's own text and not the other one's", async () => {
    const clinic = await promptFor(run, 'org-clinic');
    const software = await promptFor(run, 'org-software');
    expect(clinic).toContain(JSON.stringify(CLINIC));
    expect(clinic).not.toContain(SOFTWARE);
    expect(software).toContain(JSON.stringify(SOFTWARE));
    expect(software).not.toMatch(CLINIC_WORDS);
  });

  it('says "a business" when nothing is written', async () => {
    const prompt = await promptFor(run, 'org-empty');
    expect(prompt).toContain('a business');
    expect(prompt).not.toContain('describes as');
    expect(prompt).not.toMatch(CLINIC_WORDS);
  });

  it('says "a business" when the settings read fails, even right after a good read', async () => {
    await promptFor(run, 'org-clinic');
    h.settingsDown = true;
    const prompt = await promptFor(run, 'org-clinic');
    expect(prompt).toContain('a business');
    expect(prompt).not.toMatch(CLINIC_WORDS);
  });

  it('keeps its output rules after the description', async () => {
    const prompt = await promptFor(run, 'org-software');
    expect(prompt.indexOf('Return ONLY')).toBeGreaterThan(prompt.indexOf(SOFTWARE));
  });
});

it('the relationship prompt names no country or customer language', () => {
  expect(buildRelationshipPrompt('Ana', '', [])).not.toMatch(/peru|mostly spanish|mayormente/i);
});

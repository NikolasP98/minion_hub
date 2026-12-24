import { describe, expect, it } from 'vitest';
import { stringify } from 'devalue';
import {
  checkPluginOffEvidence,
  decodePageRecords,
  validatePageCells,
  type Observation,
} from './plugin-off-proof';

const tenants = {
  A: { org: 'synthetic-a', profile: 'admin-a' },
  B: { org: 'synthetic-b', profile: 'admin-b' },
};
const channel = (name: string) => ({ channel: name });
const wa = channel('whatsapp');
const tg = channel('telegram');
const off = { code: 'plugin_disabled' };
const contact = {
  crm: { identities: [wa, tg], timeline: [{ ...wa, source_id: 'stored-during-off' }, tg] },
};
const payloads = {
  'ui-list': [
    { entries: [{ pluginId: 'whatsapp' }], off: [] },
    { entries: [], off: ['whatsapp'] },
  ],
  layout: [{ pluginsOff: [] }, { pluginsOff: ['whatsapp'] }],
  'settings-plugins': [
    { entries: [{ pluginId: 'whatsapp' }], offEntries: [] },
    { entries: [], offEntries: [{ pluginId: 'whatsapp' }] },
  ],
  'crm-contact': [contact, contact],
  'crm-dashboard': [0, 1].map(() => ({ crm: { streamed: { stats: { channels: [wa, tg] } } } })),
  'server-channels': [
    { channels: [{ type: 'whatsapp' }, { type: 'telegram' }] },
    { channels: [{ type: 'telegram' }] },
  ],
  'server-channel': [{ channel: { type: 'whatsapp' } }, off],
  'dev-copies': [{ copies: [] }, off],
  accounts: [
    { scope: { added: [wa, tg], available: [] } },
    { scope: { added: [tg], available: [] } },
  ],
  picker: [{ identities: [wa, tg] }, { identities: [tg] }],
  'follow-up': [
    { accounts: [{ accountId: 'synthetic-wa' }], followUp: { template: 'Synthetic message' } },
    { accounts: [], followUp: null, rows: [{ id: 'preserved-activity' }] },
  ],
  stats: [
    { persisted: 51, latestPersistedAt: 1 },
    { persisted: 52, latestPersistedAt: 2 },
  ],
} as const;

const evidence = (): Observation[] =>
  Object.entries(payloads).flatMap(
    ([schema, [a, b]]) =>
      [
        {
          schema,
          org: tenants.A.org,
          profile: tenants.A.profile,
          status: 200,
          data: structuredClone(a),
        },
        {
          schema,
          org: tenants.B.org,
          profile: tenants.B.profile,
          status: ['server-channel', 'dev-copies'].includes(schema) ? 404 : 200,
          data: structuredClone(b),
        },
      ] as Observation[],
  );
const check = (observations: Observation[]) =>
  checkPluginOffEvidence(observations, tenants, 'stored-during-off');
function replace(schema: Observation['schema'], data: unknown) {
  return evidence().map((item) =>
    item.schema === schema && item.org === tenants.B.org ? { ...item, data } : item,
  );
}

describe('T030 W0-3 response evidence', () => {
  it('requires every named schema from both signed-in orgs', () => {
    expect(() => check(evidence())).not.toThrow();
    expect(() => check(evidence().filter((item) => item.schema !== 'picker'))).toThrow(/picker/);
    expect(() => check(evidence().filter((item) => item.org === tenants.B.org))).toThrow(
      /synthetic-a/,
    );
  });

  it('requires the decoded streamed path and the record stored during Off', () => {
    expect(() => check(replace('crm-dashboard', { channels: [wa] }))).toThrow(
      /crm.streamed.stats.channels/,
    );
    expect(() =>
      check(replace('crm-contact', { crm: { identities: [wa], timeline: [wa] } })),
    ).toThrow(/stored-during-off/);
  });

  it('rejects unexpected structured values beside an allowed field', () => {
    expect(() =>
      check(replace('crm-contact', { ...contact, unexpected: { selected: 'whatsapp' } })),
    ).toThrow(/unexpected.selected/);
    expect(() => check(replace('layout', { pluginsOff: [] }))).toThrow(/pluginsOff/);
  });

  it('rejects borrowed evidence from another persona and distinguishes A from B', () => {
    expect(() =>
      check(
        evidence().map((item) =>
          item.org === tenants.B.org ? { ...item, profile: tenants.A.profile } : item,
        ),
      ),
    ).toThrow(/admin-b/);
    expect(() =>
      check(
        evidence().map((item) =>
          item.schema === 'ui-list' && item.org === tenants.A.org
            ? { ...item, data: { entries: [{ pluginId: 'whatsapp' }], off: ['whatsapp'] } }
            : item,
        ),
      ),
    ).toThrow(/off/);
  });

  it('decodes initial page records and NDJSON using the same streamed paths', async () => {
    const stats = { channels: [wa, tg] };
    const initial = [
      {
        type: 'data',
        data: { crm: Promise.resolve({ streamed: { stats: Promise.resolve(stats) } }) },
      },
    ];
    const encoded = (value: unknown, reducers?: Parameters<typeof stringify>[1]) =>
      JSON.parse(stringify(value, reducers));
    const lines = [
      {
        type: 'data',
        nodes: [
          {
            type: 'data',
            data: encoded(
              { crm: { streamed: { stats: new Promise(() => {}) } } },
              {
                Promise: (value) => (value instanceof Promise ? 'stats' : false),
              },
            ),
          },
        ],
      },
      { type: 'chunk', id: 'stats', data: encoded(stats) },
    ]
      .map((item) => JSON.stringify(item))
      .join('\n');
    expect(await decodePageRecords(initial)).toEqual(await decodePageRecords(lines));
    expect(await decodePageRecords(lines)).toEqual({ crm: { streamed: { stats } } });
  });
});

describe('T028 reachable W0 browser preflight', () => {
  it('refuses a 200 for an Off deep link, Pulse for a business org, and a redirect alias', () => {
    expect(() =>
      validatePageCells([{ path: '/channels/whatsapp', state: 'off', status: 200 }]),
    ).toThrow(/404/);
    expect(() =>
      validatePageCells([{ path: '/settings/pulse', state: 'off', status: 404 }]),
    ).toThrow(/personal/);
    expect(() => validatePageCells([{ path: '/ads', state: 'off', status: 301 }])).toThrow(
      /redirect/,
    );
    expect(() =>
      validatePageCells([{ path: '/channels/whatsapp', state: 'off', status: 404 }]),
    ).not.toThrow();
  });
});

it('M5 preflights a generated redirect against its declared reachable destination', () => {
  expect(() =>
    validatePageCells([{ path: '/ads', state: 'off', status: 200, destinations: ['/socials'] }]),
  ).not.toThrow();
  expect(() =>
    validatePageCells([
      { path: '/ads', state: 'off', status: 200, destinations: ['/settings/pulse'] },
    ]),
  ).toThrow();
});

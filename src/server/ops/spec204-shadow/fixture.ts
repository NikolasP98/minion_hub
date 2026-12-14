/**
 * Synthetic spec 204 shadow fixtures shared by the unit and PostgreSQL suites. Two test
 * orgs and synthetic account names only: no production org, account or phone values.
 */
import { JOB, sha256 } from './contract';

export const ORG_A = '5ad0c0de-0000-4000-8000-00000000a001';
export const ORG_B = '5ad0c0de-0000-4000-8000-00000000b002';
export const ORG_OUT = '5ad0c0de-0000-4000-8000-00000000c003';
/** An approved test org that owns no account in any export. */
export const ORG_NONE = '5ad0c0de-0000-4000-8000-00000000d004';
export const STORE_A = 'store-a000000000000001';
export const STORE_B = 'store-b000000000000002';
export const GATEWAY_REVISION = '929722ec91e9a797a4a98579cbee56726dd059f5';
export const HUB_REVISION = '4d4a6b78082e8be24c3361783a4b9c50e726a2fc';
export const ALIAS_KEY = 'a1'.repeat(32);
/** A value that must never appear in a receipt, log or summary. */
export const SECRET_MARKER = 'fixture-secret-token-do-not-copy';
export const EXPORTED_AT = '2026-12-14T10:00:00.000Z';
export const NOW = Date.parse('2026-12-14T11:00:00.000Z');
export const EXPIRES_AT = '2026-12-21T00:00:00.000Z';

type Accounts = Record<string, Record<string, unknown>>;

/** A gateway config.get snapshot in the shape the Hub importer reads. */
export function gatewayConfig(options: {
  telegram?: Accounts;
  whatsapp?: Accounts;
  owners: Record<string, string[]>;
  bindings?: unknown[];
}) {
  const accountOrgs: Record<string, Record<string, string[]>> = { telegram: {}, whatsapp: {} };
  for (const [key, orgs] of Object.entries(options.owners)) {
    const [type, account] = key.split('/');
    accountOrgs[type][account] = orgs;
  }
  return {
    channels: {
      telegram: { dmPolicy: 'allowlist', accounts: options.telegram ?? {} },
      whatsapp: { accounts: options.whatsapp ?? {} },
      accountOrgs,
    },
    bindings: options.bindings ?? [],
  };
}

export function exportText(
  store: string,
  sequence: number,
  config: unknown,
  exportedAt = EXPORTED_AT,
) {
  return JSON.stringify({
    version: 1,
    kind: 'spec204-source-export',
    sourceStore: store,
    gatewayRevision: GATEWAY_REVISION,
    sequence,
    exportedAt,
    config,
  });
}

export function manifestText(exports: string[], overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    job: JOB,
    cohort: 'synthetic',
    runId: 'run-0001',
    destination: 'spec204-candidate-fixture',
    hubRevision: HUB_REVISION,
    gatewayRevision: GATEWAY_REVISION,
    bindingRevision: 1,
    families: ['channels'],
    sources: [STORE_A, STORE_B],
    orgs: [ORG_A, ORG_B],
    exports: exports.map((text) => {
      const parsed = JSON.parse(text) as { sourceStore: string; sequence: number };
      return { sourceStore: parsed.sourceStore, sequence: parsed.sequence, sha256: sha256(text) };
    }),
    approvedBy: 'owner',
    exclusionSignOffs: [],
    evidenceMaxAgeSeconds: 86_400,
    expiresAt: EXPIRES_AT,
    ...overrides,
  });
}

export function registryText(receiptRoot: string, entry: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    destinations: {
      'spec204-candidate-fixture': {
        writerUrlEnv: 'SPEC204_SHADOW_WRITER_URL',
        adminUrlEnv: 'SPEC204_SHADOW_ADMIN_URL',
        host: '127.0.0.1',
        port: 1,
        writerRole: 'spec204_shadow_writer',
        receiptRoot,
        ...entry,
      },
    },
  });
}

/** Seed snapshot: both stores carry a legacy account named `1` for the same org. */
export function seedConfigs() {
  const a = gatewayConfig({
    telegram: {
      '1': { name: 'Store A one', botToken: SECRET_MARKER, allowFrom: [101] },
      alpha: { name: 'Alpha', enabled: false },
      outside: { name: 'Outside' },
    },
    whatsapp: {
      sales: { name: 'Sales', dmPolicy: 'open', authDir: SECRET_MARKER, debounceMs: 500 },
    },
    owners: {
      'telegram/1': [ORG_A],
      'telegram/alpha': [ORG_A],
      'telegram/outside': [ORG_OUT],
      'whatsapp/sales': [ORG_B],
    },
    bindings: [
      { agentId: 'helper', match: { channel: 'telegram', accountId: '1' } },
      {
        agentId: 'sales_bot',
        match: { channel: 'whatsapp', accountId: 'sales', peer: { kind: 'group', id: 'g-1' } },
      },
    ],
  });
  const b = gatewayConfig({
    telegram: { '1': { name: 'Store B one', token: SECRET_MARKER } },
    owners: { 'telegram/1': [ORG_A] },
  });
  return { a, b };
}

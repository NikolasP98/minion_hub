import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  advancementStatus,
  buildReceipt,
  normalizeExport,
  parseAliasKey,
  parseExport,
  parseManifest,
  resolveDestination,
  ShadowRefusal,
  type CandidateRow,
  type CandidateState,
  type SourceExport,
} from './contract';
import { runJob, type Command } from './job';
import {
  ALIAS_KEY,
  exportText,
  gatewayConfig,
  manifestText,
  NOW,
  ORG_A,
  ORG_B,
  ORG_OUT,
  registryText,
  SECRET_MARKER,
  seedConfigs,
  STORE_A,
  STORE_B,
} from './fixture';

const root = mkdtempSync(join(tmpdir(), 'spec204-shadow-unit-'));
const env = {
  SPEC204_SHADOW_WRITER_URL: 'postgres://spec204_shadow_writer:x@127.0.0.1:1/spec204_shadow_unit',
  SPEC204_SHADOW_ADMIN_URL: 'postgres://owner:x@127.0.0.1:1/spec204_shadow_unit',
  SPEC204_SHADOW_ALIAS_KEY: ALIAS_KEY,
};
const code = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error instanceof ShadowRefusal ? error.code : 'other';
  }
  return 'accepted';
};

function seed() {
  const { a, b } = seedConfigs();
  const texts = [exportText(STORE_A, 1, a), exportText(STORE_B, 1, b)];
  const manifest = parseManifest(manifestText(texts));
  const exports = texts.map((text) => parseExport(text, manifest));
  return { texts, manifest, exports };
}

/** A candidate that holds exactly what each export says, at its revision. */
function faithfulCandidate(exports: SourceExport[], orgs: string[]): CandidateState {
  const rows: CandidateRow[] = exports.flatMap((source) =>
    normalizeExport(source, orgs).records.map((item) => ({
      family: item.family,
      sourceStore: item.sourceStore,
      sourceKey: item.sourceKey,
      orgId: item.orgId,
      value: structuredClone(item.value),
      tombstone: false,
      sourceRevision: source.revision,
      sourceSequence: source.sequence,
    })),
  );
  return {
    rows,
    cursors: exports.map((source) => ({
      sourceStore: source.sourceStore,
      sequence: source.sequence,
      revision: source.revision,
    })),
  };
}

const receiptFor = (
  manifest: ReturnType<typeof parseManifest>,
  exports: SourceExport[],
  candidate: CandidateState | null,
  now = NOW,
) =>
  buildReceipt({
    manifest,
    destination: 'spec204-candidate-fixture',
    exports,
    candidate,
    writes: [],
    error: candidate ? null : 'candidate-unavailable',
    now,
    aliasKey: parseAliasKey(ALIAS_KEY),
  });

describe('spec204 shadow contract', () => {
  it('normalizes approved exports with the Hub channel mapping, scoped by source store', () => {
    const { exports, manifest } = seed();
    const a = normalizeExport(exports[0], manifest.orgs);
    const b = normalizeExport(exports[1], manifest.orgs);
    expect(a.records.map((item) => item.sourceKey)).toEqual([
      'whatsapp/sales',
      'telegram/1',
      'telegram/alpha',
    ]);
    expect(b.records.map((item) => [item.sourceStore, item.sourceKey])).toEqual([
      [STORE_B, 'telegram/1'],
    ]);
    // Root defaults resolve exactly as the importer resolves them; secrets are never picked.
    const sales = a.records.find((item) => item.sourceKey === 'whatsapp/sales')!;
    expect(sales.value.channel).toMatchObject({ allowFrom: ['*'], settings: { debounceMs: 500 } });
    expect(sales.value.bindings).toEqual([
      { matchKind: 'group', matchPeer: 'g-1', agentId: 'sales_bot' },
    ]);
    expect(JSON.stringify([a, b])).not.toContain(SECRET_MARKER);
    expect(a.excluded).toEqual([
      {
        family: 'channels',
        sourceStore: STORE_A,
        sourceKey: 'telegram/outside',
        reason: 'out-of-scope',
      },
    ]);
  });

  it('quarantines accounts with missing or shared ownership instead of copying them', () => {
    const config = gatewayConfig({
      telegram: { orphan: {}, shared: {} },
      owners: { 'telegram/shared': [ORG_A, ORG_B] },
    });
    const text = exportText(STORE_A, 1, config);
    const manifest = parseManifest(manifestText([text]));
    const source = parseExport(text, manifest);
    const normalized = normalizeExport(source, manifest.orgs);
    expect(normalized.records).toEqual([]);
    expect(normalized.excluded.map((item) => [item.sourceKey, item.reason])).toEqual([
      ['telegram/orphan', 'ownership-unresolved'],
      ['telegram/shared', 'ownership-ambiguous'],
    ]);
    const receipt = receiptFor(manifest, [source], faithfulCandidate([source], manifest.orgs));
    expect(receipt.families[0]).toMatchObject({ quarantined: 2, eligible: false });
    expect(receipt.excluded.every((item) => item.signOff === null)).toBe(true);
  });

  it('admits only exports whose exact bytes and gateway revision the manifest approved', () => {
    const { texts, manifest } = seed();
    expect(code(() => parseExport(texts[0].replace('Store A one', 'Store A edit'), manifest))).toBe(
      'unapproved-export',
    );
    const otherRevision = texts[1].replace(/929722ec/, '00000000');
    const withRevision = parseManifest(manifestText([texts[0], otherRevision]));
    expect(code(() => parseExport(otherRevision, withRevision))).toBe('export-revision');
    expect(code(() => parseExport('{"version":1}', manifest))).toBe('export-invalid');
  });

  it('rejects an invalid manifest with a bounded code only', () => {
    const { texts } = seed();
    for (const overrides of [
      { runId: '../escape' },
      { cohort: 'Has Space' },
      { orgs: ['not-a-uuid'] },
      { families: ['agents'] },
      { expiresAt: 'tomorrow' },
      { extra: SECRET_MARKER },
    ]) {
      let error: unknown;
      try {
        parseManifest(manifestText(texts, overrides));
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ShadowRefusal);
      expect((error as Error).message).toBe('manifest-invalid');
    }
  });

  it('refuses missing, unknown and canonical destinations before any connection opens', async () => {
    const { texts } = seed();
    const cases: [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, string>,
      string,
    ][] = [
      [{ destination: undefined }, {}, {}, 'missing-destination'],
      [{ destination: '' }, {}, {}, 'missing-destination'],
      [{ destination: 'spec204-candidate-other' }, {}, {}, 'unknown-destination'],
      [{ destination: 'hub-canonical' }, {}, {}, 'canonical-destination'],
      [{ destination: 'gateway-faces' }, {}, {}, 'canonical-destination'],
      [{}, { canonical: true }, {}, 'canonical-destination'],
      [
        {},
        { writerUrlEnv: 'SUPABASE_DB_URL' },
        { SUPABASE_DB_URL: env.SPEC204_SHADOW_WRITER_URL },
        'canonical-destination',
      ],
      [
        {},
        {},
        { SPEC204_SHADOW_WRITER_URL: 'postgres://spec204_shadow_writer:x@127.0.0.1:1/postgres' },
        'destination-invalid',
      ],
      [
        {},
        {},
        { SPEC204_SHADOW_WRITER_URL: 'postgres://app_ledger:x@127.0.0.1:1/spec204_shadow_unit' },
        'destination-invalid',
      ],
      [
        {},
        {},
        { SPEC204_SHADOW_ADMIN_URL: 'postgres://owner:x@127.0.0.1:1/spec204_shadow_other' },
        'destination-invalid',
      ],
      [{}, {}, { SPEC204_SHADOW_WRITER_URL: '' }, 'destination-invalid'],
    ];
    for (const [manifestOverrides, entry, envOverrides, expected] of cases) {
      const connect = vi.fn(() => {
        throw new Error('must not connect');
      });
      for (const command of ['provision', 'run', 'compare', 'stop', 'discard'] as Command[]) {
        const result = await runJob({
          command,
          manifestText: manifestText(texts, manifestOverrides),
          registryText: registryText(root, entry),
          exportTexts: texts,
          env: { ...env, ...envOverrides },
          now: () => NOW,
          connect,
        });
        expect([command, result.code, result.exitCode]).toEqual([command, expected, 2]);
      }
      expect(connect).not.toHaveBeenCalled();
    }
    // The registry lookup itself never accepts an unlisted entry under an allowlisted name.
    expect(
      code(() =>
        resolveDestination(
          'spec204-candidate-fixture',
          JSON.stringify({ version: 1, destinations: {} }),
          env,
        ),
      ),
    ).toBe('unknown-destination');
  });

  it('refuses reads and writes after expiry, before connecting', async () => {
    const { texts } = seed();
    const connect = vi.fn();
    for (const command of ['provision', 'run', 'compare'] as Command[]) {
      const result = await runJob({
        command,
        manifestText: manifestText(texts),
        registryText: registryText(root),
        exportTexts: texts,
        env,
        now: () => Date.parse('2026-12-21T00:00:00.000Z'),
        connect,
      });
      expect(result.code).toBe('run-expired');
    }
    const early = await runJob({
      command: 'expire',
      manifestText: manifestText(texts),
      registryText: registryText(root),
      exportTexts: [],
      env,
      now: () => NOW,
      connect,
    });
    expect(early.code).toBe('not-expired');
    expect(connect).not.toHaveBeenCalled();
  });

  it('assigns each receipt disposition from revisions, evidence age and resolved state', () => {
    const { manifest, exports } = seed();
    const faithful = faithfulCandidate(exports, manifest.orgs);
    const complete = receiptFor(manifest, exports, faithful);
    expect(complete.status).toBe('complete');
    expect(complete.families[0]).toMatchObject({
      expected: 4,
      compared: 4,
      complete: 4,
      excluded: 1,
      eligible: true,
    });
    expect(new Set(complete.records.map((item) => item.record)).size).toBe(4);

    // missing: the candidate lacks a record, or is unavailable altogether.
    const lacking = structuredClone(faithful);
    lacking.rows = lacking.rows.filter((row) => row.sourceKey !== 'telegram/alpha');
    expect(receiptFor(manifest, exports, lacking).families[0]).toMatchObject({
      missing: 1,
      eligible: false,
    });
    const unavailable = receiptFor(manifest, exports, null);
    expect(unavailable.families[0]).toMatchObject({ missing: 4, compared: 0, eligible: false });
    expect(unavailable.error).toBe('candidate-unavailable');

    // stale: a revision differs, or the export is older than the approved window.
    const older = structuredClone(faithful);
    older.rows[0].sourceRevision = '0'.repeat(64);
    expect(receiptFor(manifest, exports, older).families[0]).toMatchObject({
      stale: 1,
      eligible: false,
    });
    const late = receiptFor(manifest, exports, faithful, NOW + 2 * 86_400_000);
    expect(late.families[0]).toMatchObject({ stale: 4 });
    expect(late.sources.every((item) => item.evidence === 'expired')).toBe(true);

    // divergent: same revision, different resolved state (or a live row the source lacks).
    const edited = structuredClone(faithful);
    edited.rows.find((row) => row.sourceKey === 'telegram/1')!.value!.channel.allowFrom = ['999'];
    edited.rows.push({ ...structuredClone(faithful.rows[0]), sourceKey: 'telegram/extra' });
    expect(receiptFor(manifest, exports, edited).families[0]).toMatchObject({
      divergent: 2,
      eligible: false,
    });

    // An agreed tombstone at the source revision is complete and not counted as coverage.
    const tombstoned = structuredClone(faithful);
    tombstoned.rows.push({
      ...structuredClone(faithful.rows[0]),
      sourceKey: 'telegram/gone',
      value: null,
      orgId: null,
      tombstone: true,
    });
    const withTombstone = receiptFor(manifest, exports, tombstoned);
    expect(withTombstone.families[0]).toMatchObject({ expected: 4, complete: 5, eligible: true });
    expect(withTombstone.records.filter((item) => item.tombstone)).toHaveLength(1);

    // A store the manifest approved but no export reached is missing evidence.
    expect(receiptFor(manifest, [exports[0]], faithful).families[0].eligible).toBe(false);
  });

  it('keeps raw org ids, account ids and source values out of the receipt and summary', async () => {
    const { manifest, exports } = seed();
    const receipt = receiptFor(manifest, exports, faithfulCandidate(exports, manifest.orgs));
    const text = JSON.stringify(receipt);
    for (const raw of [
      ORG_A,
      ORG_B,
      ORG_OUT,
      SECRET_MARKER,
      'alpha',
      'sales',
      'Store A one',
      'helper',
      '"1"',
    ])
      expect(text).not.toContain(raw);
    expect(receipt.records.every((item) => /^record-[0-9a-f]{16}$/.test(item.record))).toBe(true);
    expect(
      receipt.records.every((item) => item.org === null || /^org-[0-9a-f]{16}$/.test(item.org)),
    ).toBe(true);
  });

  it('ends advancement eligibility on incomplete receipts, expiry, stop and discard', () => {
    const { manifest, exports } = seed();
    const receipt = receiptFor(manifest, exports, faithfulCandidate(exports, manifest.orgs));
    expect(advancementStatus(receipt, [], NOW)).toEqual({ eligible: true, reasons: [] });
    expect(advancementStatus(receipt, ['stop'], NOW).reasons).toEqual(['marker-stop']);
    expect(advancementStatus(receipt, ['discard'], NOW).eligible).toBe(false);
    expect(advancementStatus(receipt, [], Date.parse(receipt.expiresAt)).reasons).toEqual([
      'expired',
    ]);
    expect(advancementStatus(null, [], NOW).reasons).toEqual(['no-receipt']);
  });

  it('imports only Node built-ins, postgres and the pure channel projection', () => {
    const here = dirname(new URL(import.meta.url).pathname);
    const entries = ['cli.ts', 'job.ts', 'storage.ts', 'contract.ts'].map((file) =>
      join(here, file),
    );
    const seen = new Set<string>();
    const external = new Set<string>();
    const queue = [...entries];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      for (const [, specifier] of source.matchAll(/(?:import|export)[^'"]*?from\s+'([^']+)'/g)) {
        if (specifier.startsWith('.')) queue.push(resolve(dirname(file), `${specifier}.ts`));
        else external.add(specifier.startsWith('node:') ? 'node:*' : specifier);
      }
      expect(source).not.toMatch(/\bimport\(/);
    }
    expect([...external].sort()).toEqual(['node:*', 'postgres']);
    const files = [...seen].map((file) => file.slice(file.indexOf('src/'))).sort();
    expect(files).toEqual([
      'src/server/ops/spec204-shadow/cli.ts',
      'src/server/ops/spec204-shadow/contract.ts',
      'src/server/ops/spec204-shadow/job.ts',
      'src/server/ops/spec204-shadow/storage.ts',
      'src/server/services/channel-projection.ts',
    ]);
    const closure = [...seen].map((file) => readFileSync(file, 'utf8')).join('\n');
    for (const forbidden of [
      'importGatewayChannels',
      'backfillAllGatewayChannels',
      'writeChannelRows',
      'gatewayCall',
      'config.patch',
      'invalidateTags',
      'reconcileOrgConfig',
      'publishChannel',
      'signalChannelChange',
      'fetch(',
      'getCoreDb',
      'withOrgCore',
    ])
      expect(closure).not.toContain(forbidden);
  });
});

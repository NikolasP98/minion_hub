import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createVitest } from 'vitest/node';
import {
  isOrdinaryVitestNativeExclusion,
  NATIVE_POSTGRES_LANES,
  NATIVE_POSTGRES_MANIFEST,
} from './native-postgres-manifest';

function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : [file.replaceAll('\\', '/')];
  });
}

export function validateNativePostgresOwnership(
  discovered: readonly string[],
  manifest: Record<
    string,
    readonly {
      file: string;
      requiredBehaviors: readonly string[];
      minimumAssertions: number;
      exactAssertions?: boolean;
    }[]
  >,
  present: (file: string) => boolean,
) {
  const ownership = new Map<string, string[]>();
  for (const [lane, admissions] of Object.entries(manifest)) {
    for (const admission of admissions) {
      ownership.set(admission.file, [...(ownership.get(admission.file) ?? []), lane]);
      if (!present(admission.file)) throw new Error(`Missing native fixture: ${admission.file}`);
      if (!isOrdinaryVitestNativeExclusion(admission.file)) {
        throw new Error(`Manifest contains a non-native fixture: ${admission.file}`);
      }
      if (admission.minimumAssertions < 1 || admission.requiredBehaviors.length < 1) {
        throw new Error(`Native admission lacks semantic evidence: ${admission.file}`);
      }
      if (admission.requiredBehaviors.length !== admission.minimumAssertions) {
        throw new Error(
          `Native admission does not name every ratcheted behavior: ${admission.file}`,
        );
      }
      if (new Set(admission.requiredBehaviors).size !== admission.requiredBehaviors.length) {
        throw new Error(`Native admission repeats a behavior: ${admission.file}`);
      }
    }
  }
  for (const [file, lanes] of ownership) {
    if (lanes.length !== 1) throw new Error(`Native fixture has duplicate ownership: ${file}`);
  }
  const expected = [...new Set(discovered)].sort();
  const admitted = [...ownership.keys()].sort();
  if (JSON.stringify(expected) !== JSON.stringify(admitted)) {
    const missing = expected.filter((file) => !ownership.has(file));
    const extra = admitted.filter((file) => !expected.includes(file));
    throw new Error(
      `Native ownership drift; missing=[${missing.join(', ')}] extra=[${extra.join(', ')}]`,
    );
  }
}

describe('native PostgreSQL ownership manifest', () => {
  it('admits exact L01-L08 once to principal and excludes L1 from ordinary discovery', () => {
    const file = 'src/server/services/gateway-session-authority.sql.integration.test.ts';
    const owners = Object.entries(NATIVE_POSTGRES_MANIFEST).flatMap(([lane, rows]) =>
      rows.filter((r) => r.file === file).map((row) => ({ lane, row })),
    );
    expect(owners).toHaveLength(1);
    expect(owners[0].lane).toBe('principal');
    expect(owners[0].row).toMatchObject({ minimumAssertions: 8, exactAssertions: true });
    expect(owners[0].row.requiredBehaviors).toEqual([
      'gateway session authority L01 exact certified binding',
      'gateway session authority L02 restart and lost reply',
      'gateway session authority L03 owner and delegate admission',
      'gateway session authority L04 identity provenance and canonical target refusal',
      'gateway session authority L05 explicit session grants',
      'gateway session authority L06 transaction and revocation ordering',
      'gateway session authority L07 revisions and current reads after restart',
      'gateway session authority L08 schema seed and guarded rollback',
    ]);
    expect(isOrdinaryVitestNativeExclusion(file)).toBe(true);
  });
  it('matches every file excluded by the ordinary Vitest native policy exactly once', async () => {
    const discovered = sourceFiles('src')
      .map((file) => path.relative(process.cwd(), file).replaceAll('\\', '/'))
      .filter(isOrdinaryVitestNativeExclusion);
    validateNativePostgresOwnership(discovered, NATIVE_POSTGRES_MANIFEST, existsSync);
    expect(discovered.length).toBeGreaterThan(0);
    expect(NATIVE_POSTGRES_LANES).toHaveLength(9);
    const audit = NATIVE_POSTGRES_MANIFEST['qa-native'].filter(
      ({ file }) => file === 'src/server/services/pos/accounts/audit.sql.integration.test.ts',
    );
    const branding = NATIVE_POSTGRES_MANIFEST['qa-native'].find(
      ({ file }) => file === 'src/server/services/organization-branding.sql.integration.test.ts',
    );
    expect(branding?.minimumAssertions).toBe(8);
    expect(branding?.requiredBehaviors).toHaveLength(8);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ exactAssertions: true, minimumAssertions: 8 });
    expect(audit[0].requiredBehaviors).toHaveLength(8);
    const crmBulk = NATIVE_POSTGRES_MANIFEST['qa-native'].find(
      ({ file }) => file === 'src/server/services/crm-contact-tags-bulk.sql.integration.test.ts',
    );
    expect(crmBulk?.minimumAssertions).toBe(4);
    expect(crmBulk?.requiredBehaviors).toHaveLength(4);
    try {
      for (const key of Object.keys(process.env)) {
        if (/^REQUIRE_[A-Z_]+_POSTGRES$/.test(key)) vi.stubEnv(key, undefined);
      }
      const discover = async () => {
        const vitest = await createVitest('test', {
          config: path.resolve('vitest.config.ts'),
          watch: false,
        });
        try {
          return new Set(
            (await vitest.globTestSpecifications()).map((spec) =>
              path.relative(process.cwd(), spec.moduleId).replaceAll('\\', '/'),
            ),
          );
        } finally {
          await vitest.close();
        }
      };
      const ordinary = await discover();
      expect(ordinary.has('src/server/services/scheduling-bookings.assistant.test.ts')).toBe(true);
      for (const file of discovered) expect(ordinary.has(file), file).toBe(false);
      vi.stubEnv('REQUIRE_QA_NATIVE_POSTGRES', '1');
      const native = await discover();
      for (const file of discovered) expect(native.has(file), file).toBe(true);
      expect([...native].filter((file) => !ordinary.has(file)).sort()).toEqual(discovered.sort());
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('excludes native fixtures from ordinary Vitest discovery', () => {
    const output = execFileSync(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'list', '--filesOnly', '--json'],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !/^REQUIRE_[A-Z_]+_POSTGRES$/.test(key)),
        ),
      },
    );
    const selected = (JSON.parse(output) as { file: string }[]).map(({ file }) =>
      path.relative(process.cwd(), file).replaceAll('\\', '/'),
    );
    expect(selected).toContain('scripts/qc/native-postgres-manifest.test.ts');
    expect(selected.filter(isOrdinaryVitestNativeExclusion)).toEqual([]);
  }, 30_000);

  it('rejects omissions, duplicate ownership, missing files and non-native admissions', () => {
    const admission = { minimumAssertions: 1, requiredBehaviors: ['critical behavior'] };
    const discovered = ['src/a.sql.integration.test.ts'];
    expect(() => validateNativePostgresOwnership(discovered, {}, () => true)).toThrow('missing=');
    expect(() =>
      validateNativePostgresOwnership(
        discovered,
        {
          one: [{ file: discovered[0], ...admission }],
          two: [{ file: discovered[0], ...admission }],
        },
        () => true,
      ),
    ).toThrow('duplicate ownership');
    expect(() =>
      validateNativePostgresOwnership(
        discovered,
        { one: [{ file: discovered[0], ...admission }] },
        () => false,
      ),
    ).toThrow('Missing native fixture');
    expect(() =>
      validateNativePostgresOwnership(
        ['src/ordinary.test.ts'],
        { one: [{ file: 'src/ordinary.test.ts', ...admission }] },
        () => true,
      ),
    ).toThrow('non-native');
  });
});

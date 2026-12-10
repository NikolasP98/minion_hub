#!/usr/bin/env bun
/**
 * Expand, then contract: a migration must not break the code that is still
 * running when it applies — the previous Vercel deployment until the new one
 * is live, and the netcup hub worker until it is redeployed. Fails a changed
 * supabase/migrations/*.sql that drops or renames something, adds NOT NULL,
 * changes a column type, or drops a constraint/index the same file does not
 * re-create — unless the PR has the `contract-step` label (and its body names
 * the release that stopped using what is removed). See AGENTS.md.
 * Also fails duplicate migration versions across the checkout, regardless of labels.
 *
 * Usage:
 *   bun scripts/qa/check-migration-compat.ts --base HEAD^1
 *     — CI mode (same diff/label source as check-migration-seed-pairing.ts)
 *   bun scripts/qa/check-migration-compat.ts --files a.sql b.sql --labels contract-step
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedFilesFromGit, readPrEvent } from './check-migration-seed-pairing';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MIGRATION_RE = /^supabase\/migrations\/.*\.sql$/;
export const CONTRACT_STEP_LABEL = 'contract-step';

// These exact pairs predate this gate. A third file or a replacement is not exempt.
const HISTORICAL_VERSION_COLLISIONS = new Map<string, readonly string[]>([
  [
    '20260725030000',
    ['20260725030000_fin_product_components.sql', '20260725030000_qdrant_owned_embeddings.sql'],
  ],
  [
    '20261204120000',
    [
      '20261204120000_sched_event_kinds_default_fill.sql',
      '20261204120000_whatsapp_number_claims.sql',
    ],
  ],
]);

export function duplicateMigrationVersions(filenames: readonly string[]): string[][] {
  const byVersion = new Map<string, string[]>();
  for (const file of filenames.filter((name) => name.endsWith('.sql')).sort()) {
    // Match the version key used by scripts/db-migrate.ts.
    const version = file.replace(/_.*/, '');
    const group = byVersion.get(version) ?? [];
    group.push(file);
    byVersion.set(version, group);
  }
  return Array.from(byVersion.entries())
    .filter(([version, files]) => {
      if (files.length < 2) return false;
      const historical = HISTORICAL_VERSION_COLLISIONS.get(version);
      return (
        historical?.length !== files.length || !historical.every((file) => files.includes(file))
      );
    })
    .map(([, files]) => files);
}

const CONTRACTING: ReadonlyArray<[string, RegExp]> = [
  ['drop column', /\bdrop\s+column\b/],
  ['drop table', /\bdrop\s+table\b/],
  ['rename', /\brename\b/],
  ['set not null', /\bset\s+not\s+null\b/],
  ['column type change', /\balter\s+column\s+(?:"[^"]+"|\w+)\s+(?:set\s+data\s+)?type\b/],
];
const NAME = String.raw`(?:\w+\.)?"?(\w+)"?`;
const DROPPED_KEY = new RegExp(
  String.raw`\bdrop\s+(constraint|index)\s+(?:concurrently\s+)?(?:if\s+exists\s+)?${NAME}`,
  'g',
);

/** Lowercased SQL without comments, so a commented-out statement never trips the check. */
function normalize(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .toLowerCase();
}

/** Pure: the contracting statements found in one migration file. */
export function contractingStatements(sql: string): string[] {
  const text = normalize(sql);
  const found = CONTRACTING.filter(([, re]) => re.test(text)).map(([what]) => what);
  for (const [, kind, name] of text.matchAll(DROPPED_KEY)) {
    const recreated = new RegExp(
      String.raw`\b(?:add\s+constraint|index(?:\s+concurrently)?(?:\s+if\s+not\s+exists)?)\s+"?${name}"?\b`,
    );
    if (!recreated.test(text)) found.push(`drop ${kind} ${name} (not re-created)`);
  }
  return found;
}

export interface CompatResult {
  ok: boolean;
  findings: ReadonlyArray<{ file: string; statements: string[] }>;
}

export function evaluateCompat(input: {
  migrations: ReadonlyArray<{ file: string; sql: string }>;
  labels: readonly string[];
}): CompatResult {
  const findings = input.migrations
    .map(({ file, sql }) => ({ file, statements: contractingStatements(sql) }))
    .filter((f) => f.statements.length > 0);
  return { ok: findings.length === 0 || input.labels.includes(CONTRACT_STEP_LABEL), findings };
}

function main(): void {
  const duplicates = duplicateMigrationVersions(readdirSync(join(ROOT, 'supabase', 'migrations')));
  if (duplicates.length > 0) {
    console.error(
      'check-migration-compat FAILED — duplicate migration versions (the ledger applies only one file per version):\n' +
        duplicates.map((files) => `  - ${files.join(', ')}`).join('\n'),
    );
    process.exit(1);
  }
  const argv = process.argv.slice(2);
  const at = (flag: string) => argv.indexOf(flag);
  let changed: string[];
  let labels: string[];
  if (at('--files') !== -1) {
    changed = argv.slice(at('--files') + 1).filter((a) => !a.startsWith('--'));
    labels = at('--labels') !== -1 ? argv[at('--labels') + 1].split(',') : [];
  } else {
    const pr = readPrEvent();
    const baseIndex = at('--base');
    const base =
      (baseIndex === -1 ? undefined : argv[baseIndex + 1]) ??
      pr.baseSha ??
      (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : '');
    if (!base)
      throw new Error('no base to diff against — pass --base or --files, or run in a PR context');
    changed = changedFilesFromGit(base);
    labels = pr.labels;
  }
  const migrations = changed
    .filter((f) => MIGRATION_RE.test(f) && existsSync(join(ROOT, f)))
    .map((file) => ({ file, sql: readFileSync(join(ROOT, file), 'utf8') }));
  const result = evaluateCompat({ migrations, labels });
  const list = result.findings.map((f) => `  - ${f.file}: ${f.statements.join(', ')}`).join('\n');
  if (!result.ok) {
    console.error(
      'check-migration-compat FAILED — these migrations contract the schema, which breaks the\n' +
        'code still running while they apply (the previous deployment and the netcup worker):\n' +
        `${list}\n\nExpand first (add the new shape, ship code that uses it, redeploy the worker),\n` +
        `then contract in a later PR labelled \`${CONTRACT_STEP_LABEL}\` whose body names the release\n` +
        'that stopped using what is removed. See AGENTS.md "Migrations: expand, then contract".',
    );
    process.exit(1);
  }
  console.log(
    result.findings.length === 0
      ? `check-migration-compat OK — ${migrations.length} changed migration(s), none contracting.`
      : `check-migration-compat OK — contracting statements allowed by \`${CONTRACT_STEP_LABEL}\`:\n${list}`,
  );
}

if (import.meta.main) main();

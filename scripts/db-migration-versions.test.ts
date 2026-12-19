import { describe, expect, it } from 'vitest';
import { inspectMigrationVersions } from './db-migration-versions';

const scheduling = '20261204120000_sched_event_kinds_default_fill.sql';
const claims = '20261204120000_whatsapp_number_claims.sql';
const extra = '20261204120000_extra.sql';
const finance = '20260725030000_fin_product_components.sql';
const embeddings = '20260725030000_qdrant_owned_embeddings.sql';
const repair = '20261210012000_whatsapp_number_claims_repair.sql';

describe('migration version preflight', () => {
  it('retains every filename and the established execution order for the two legacy pairs', () => {
    expect([
      ...inspectMigrationVersions([
        claims,
        scheduling,
        embeddings,
        finance,
        repair,
        '20261210012000_notes.md',
      ]),
    ]).toEqual([
      ['20260725030000', [finance, embeddings]],
      ['20261204120000', [scheduling, claims]],
      ['20261210012000', [repair]],
    ]);
  });

  it('refuses collisions at a new version', () => {
    expect(() =>
      inspectMigrationVersions(['20261210013000_second.sql', '20261210013000_first.sql']),
    ).toThrow(/20261210013000_first\.sql, 20261210013000_second\.sql/);
  });

  it('refuses an extra or replacement file at a historical version', () => {
    expect(() => inspectMigrationVersions([claims, extra, scheduling])).toThrow(extra);
    expect(() => inspectMigrationVersions([claims, extra])).toThrow(extra);
    const replacement = '20260725030000_replacement.sql';
    expect(() => inspectMigrationVersions([finance, embeddings, replacement])).toThrow(replacement);
  });
});

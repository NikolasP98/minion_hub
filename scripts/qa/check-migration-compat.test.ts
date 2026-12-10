import { describe, expect, it } from 'vitest';
import {
  contractingStatements,
  duplicateMigrationVersions,
  evaluateCompat,
} from './check-migration-compat';

const file = 'supabase/migrations/20261206000000_fixture.sql';

describe('duplicate migration versions', () => {
  const scheduling = '20261204120000_sched_event_kinds_default_fill.sql';
  const claims = '20261204120000_whatsapp_number_claims.sql';
  const extra = '20261204120000_extra.sql';
  const finance = '20260725030000_fin_product_components.sql';
  const embeddings = '20260725030000_qdrant_owned_embeddings.sql';

  it('allows unique versions and only the exact historical pairs', () => {
    expect(
      duplicateMigrationVersions([
        claims,
        scheduling,
        embeddings,
        finance,
        '20261210012000_whatsapp_number_claims_repair.sql',
        '20261210012000_notes.md',
      ]),
    ).toEqual([]);
  });

  it('rejects duplicates at any new version', () => {
    const first = '20261210013000_first.sql';
    const second = '20261210013000_second.sql';
    expect(duplicateMigrationVersions([second, first])).toEqual([[first, second]]);
  });

  it('rejects an added file or a renamed historical file at a historical version', () => {
    expect(duplicateMigrationVersions([claims, extra, scheduling])).toEqual([
      [extra, scheduling, claims],
    ]);
    expect(duplicateMigrationVersions([claims, extra])).toEqual([[extra, claims]]);
    expect(
      duplicateMigrationVersions([finance, embeddings, '20260725030000_replacement.sql']),
    ).toEqual([[finance, embeddings, '20260725030000_replacement.sql']]);
  });
});

describe('check-migration-compat (expand, then contract)', () => {
  it('fails a migration that adds NOT NULL, and passes it with the contract-step label', () => {
    const sql = 'alter table pos_tickets alter column note set not null;';
    expect(evaluateCompat({ migrations: [{ file, sql }], labels: [] })).toEqual({
      ok: false,
      findings: [{ file, statements: ['set not null'] }],
    });
    expect(evaluateCompat({ migrations: [{ file, sql }], labels: ['contract-step'] }).ok).toBe(
      true,
    );
  });

  it('flags drops, renames and type changes', () => {
    expect(
      contractingStatements(`
        alter table a drop column b;
        drop table if exists c;
        alter table d rename column e to f;
        alter table g alter column h type bigint;
      `),
    ).toEqual(['drop column', 'drop table', 'rename', 'column type change']);
  });

  it('passes an additive migration and ignores commented-out statements', () => {
    const sql = `
      -- alter table a drop column b;
      /* alter table a alter column c set not null; */
      alter table a add column d text;
      create index if not exists a_d_idx on a (d);
    `;
    expect(evaluateCompat({ migrations: [{ file, sql }], labels: [] })).toEqual({
      ok: true,
      findings: [],
    });
  });

  it('passes a dropped index or constraint the same file re-creates, flags one it does not', () => {
    expect(
      contractingStatements(`
        drop index if exists public.a_d_idx;
        create unique index a_d_idx on a (org_id, d);
        alter table a drop constraint a_org_fkey;
        alter table a add constraint a_org_fkey foreign key (org_id) references orgs(id);
      `),
    ).toEqual([]);
    expect(contractingStatements('drop index concurrently if exists a_uniq;')).toEqual([
      'drop index a_uniq (not re-created)',
    ]);
  });
});

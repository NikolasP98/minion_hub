import { describe, expect, it } from 'vitest';
import { contractingStatements, evaluateCompat } from './check-migration-compat';

const file = 'supabase/migrations/20261206000000_fixture.sql';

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

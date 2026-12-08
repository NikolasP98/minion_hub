import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Spec 138 H3: sales/stock documents are never deleted, so nothing may cascade a delete onto them.
const FLOOR = '20261120130000';
const PROTECTED = [
  'pos_tickets',
  'pos_ticket_lines',
  'pos_payments',
  'fin_invoices',
  'stk_entries',
  'fin_purchases',
  'stk_ledger',
];
const migrationsUrl = new URL('../../supabase/migrations/', import.meta.url);

/** Fast source gate for ordinary DDL. CI also checks the replayed native catalog. */
export function cascadeViolations(sql: string): string[] {
  const text = sql
    .replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|\/\*[\s\S]*?\*\/|--[^\n]*/g, (token) =>
      token.startsWith('"') ? token : ' ',
    )
    .toLowerCase();
  const child = new RegExp(
    `\\b(?:alter|create)\\s+table\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:only\\s+)?(?:"?public"?\\s*\\.\\s*)?"?(?:${PROTECTED.join('|')})"?(?![\\w."$])`,
  );
  return text
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => child.test(s) && /\breferences\b[\s\S]*\bon delete cascade\b/.test(s));
}

describe('no new ON DELETE CASCADE onto document tables', () => {
  it.each([
    'pos_tickets',
    'pos_ticket_lines',
    'pos_payments',
    'fin_invoices',
    'stk_entries',
    'fin_purchases',
    'stk_ledger',
  ])('rejects cascades that delete %s', (child) => {
    expect(
      cascadeViolations(`alter table only "public"."${child}"
      add foreign key (org_id) references public.organizations (id)
      on /* constraint action */ delete cascade;`),
    ).toHaveLength(1);
  });

  it('permits an unprotected child even if the parent is protected', () => {
    expect(
      cascadeViolations(`create table public.cache (
      id uuid references public.pos_tickets(id) on delete cascade
    );`),
    ).toEqual([]);
  });

  it('does not confuse data strings or different tables with FK actions on a protected child', () => {
    expect(
      cascadeViolations(`create table public.pos_tickets (
      org_id uuid references public.organizations(id) on delete restrict,
      note text default 'ON DELETE CASCADE'
    ); alter table public.cache add foreign key (org_id)
      references public.organizations(id) on delete cascade;`),
    ).toEqual([]);
  });

  it('no migration after the H3 revoke adds one', () => {
    const later = readdirSync(migrationsUrl)
      .filter((f) => f.endsWith('.sql') && f.split('_')[0] > FLOOR)
      .sort();
    for (const file of later) {
      const v = cascadeViolations(readFileSync(new URL(file, migrationsUrl), 'utf8'));
      expect(
        v,
        `${file}: ON DELETE CASCADE onto ${PROTECTED.join('/')} is forbidden (spec 138 H3). Use ON DELETE RESTRICT, and cancel or void the document instead of deleting it.`,
      ).toEqual([]);
    }
  });
});

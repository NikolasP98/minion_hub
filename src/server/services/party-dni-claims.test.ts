import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  setPartyDob,
  setPartyDniVerified,
  setPartyDocument,
  validatePendingDnis,
} from './party.service';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@minion-stack/crm-sdk', async (original) => ({
  ...(await original<typeof import('@minion-stack/crm-sdk')>()),
  lookupDni: lookup,
  dniNameMatches: () => true,
}));
vi.mock('@minion-stack/cache', async (original) => ({
  ...(await original<typeof import('@minion-stack/cache')>()),
  invalidateTags: async () => {},
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (scope: { db: ReturnType<typeof drizzle> }, fn: (tx: unknown) => unknown) =>
    scope.db.transaction(async (tx) =>
      fn({
        select: tx.select.bind(tx),
        update: tx.update.bind(tx),
        execute: async (...args: Parameters<typeof tx.execute>) => (await tx.execute(...args)).rows,
      }),
    ),
}));

it.each(['current', 'corrected', 'overridden', 'reclaimed', 'manual-dob', 'manual-name'])(
  'applies a registry reply only if the claim is current (%s)',
  async (caseName) => {
    const pg = new PGlite();
    const id = crypto.randomUUID();
    const ctx = { db: drizzle(pg), tenantId: 'fixture-org' } as unknown as CoreCtx;
    try {
      await pg.exec(`
      create table parties (
        id uuid primary key, org_id text not null, type text default 'person',
        name text, doc_number text, doc_type text, dni_verified boolean default false,
        dob date, updated_at timestamptz default now(), metadata jsonb default '{}'
      );
      create table crm_contacts (
        org_id text not null, party_id uuid, display_name text, updated_at timestamptz,
        deleted_at timestamptz
      );
    `);
      await pg.query(
        "insert into parties(id,org_id,name,doc_number) values ($1,'fixture-org','Original name','00000001')",
        [id],
      );
      await pg.query(
        "insert into crm_contacts(org_id,party_id,display_name) values ('fixture-org',$1,'Original name')",
        [id],
      );
      const found = {
        status: 'found',
        person: {
          nombres: 'Registry name',
          nombre_completo: 'Registry name',
          apellido_paterno: '',
          apellido_materno: '',
          genero: '',
          codigo_verificacion: '',
          fecha_nacimiento: '01/01/1990',
        },
      };
      let release!: (result: unknown) => void;
      lookup.mockReset().mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const old = validatePendingDnis(ctx, 'fixture');
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith('00000001', 'fixture'));
      if (caseName === 'corrected') {
        await expect(setPartyDocument(ctx, id, '00000002')).resolves.toMatchObject({ ok: true });
      } else if (caseName === 'overridden') {
        await setPartyDniVerified(ctx, id, false);
      } else if (caseName === 'manual-dob') {
        await expect(setPartyDob(ctx, id, '2001-02-03')).resolves.toBe('ok');
      } else if (caseName === 'manual-name') {
        // Owner rule: a verified document carries its official name, even over a rename made meanwhile.
        await pg.exec("update crm_contacts set display_name='Typed name'");
      } else if (caseName === 'reclaimed') {
        await pg.exec("update parties set updated_at=now()-interval '6 minutes'");
        lookup.mockResolvedValueOnce({ status: 'not_found' });
        await expect(validatePendingDnis(ctx, 'fixture')).resolves.toMatchObject({ not_found: 1 });
      }
      release(found);
      const current = ['current', 'manual-dob', 'manual-name'].includes(caseName);
      await expect(old).resolves.toMatchObject({ verified: current ? 1 : 0 });
      expect(
        (await pg.query('select name, doc_number, dni_verified, dob::text from parties')).rows,
      ).toEqual([
        {
          name: current ? 'Registry name' : 'Original name',
          doc_number: caseName === 'corrected' ? '00000002' : '00000001',
          dni_verified: current,
          dob: caseName === 'manual-dob' ? '2001-02-03' : current ? '1990-01-01' : null,
        },
      ]);
      expect((await pg.query('select display_name from crm_contacts')).rows).toEqual([
        { display_name: current ? 'Registry name' : 'Original name' },
      ]);
    } finally {
      await pg.close();
    }
  },
  20_000,
);

import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';

const { env } = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock('$env/dynamic/private', () => ({ env }));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (query: Parameters<typeof db.execute>[0]) => (await db.execute(query)).rows,
    transaction: db.transaction.bind(db),
  }),
  getOrgTransactionDb: () => db,
}));
vi.mock('$server/services/crm-contacts.service', () => ({
  bustCrmList: async () => {},
}));

vi.mock('$server/services/rbac.service', () => ({
  listOrgCapabilityKeys: async (tenantId: string, profileId: string) =>
    (tenantId === org && profileId === managerId) ||
    (tenantId === otherOrg && profileId === otherManagerId)
      ? ['crm:manage']
      : [],
}));

import { getCoreDb } from '$server/db/pg-client';
import { siteLeadBookingContact } from '$server/services/site-lead-intake.service';
import { listFeed } from '$server/services/inbox/inbox.service';
import { POST } from './+server';

const org = '0c0cd06e-c19b-45fa-af06-39f940b0721c';
const otherOrg = '37c3cf6b-e0c5-4b0e-81e9-ec857ff9d8dc';
const existingId = '9523fb8c-ec48-486f-8d36-c712f98dfa6c';
const otherContactId = '5659d38d-b2be-4a9e-b618-8a8f518e9b81';
const managerId = '204d24c6-c213-4fac-86fb-b09ca7375493';
const otherManagerId = '4bb4fede-eee8-46fe-921b-f147f13aba57';
const contactNotice = 'crm.site_contact_form';
const key = 'a'.repeat(43);
const firstLead = {
  name: 'Demo Visitor',
  email: 'demo@example.test',
  phone: '+51 912 345 678',
  company: 'Studio Demo',
  message: 'Please tell me about your plans.',
};

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  env.HUB_LEAD_INTAKE_ORG_ID = org;
  env.HUB_LEAD_INTAKE_KEY = key;
  client = new PGlite();
  db = drizzle(client);
  await client.exec(`
    create role app_ledger nologin;
    create table organizations (id uuid primary key, status text not null default 'active');
    create table parties (id uuid primary key, org_id text not null, email text, phone9 text);
    create table crm_contacts (
      id uuid primary key default gen_random_uuid(),
      org_id text not null,
      human_id text,
      display_name text,
      profile_id uuid,
      party_id uuid,
      owner_id uuid,
      lifecycle_override text,
      source text not null default 'harvested',
      custom_fields jsonb not null default '{}',
      first_touch jsonb,
      deleted_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table crm_contact_identities (
      id uuid primary key default gen_random_uuid(),
      org_id text not null,
      contact_id uuid not null references crm_contacts(id),
      channel text not null,
      external_id text not null,
      handle text,
      created_at timestamptz not null default now(),
      unique (org_id, channel, external_id)
    );
    create table crm_activities (
      id uuid primary key default gen_random_uuid(),
      org_id text not null,
      contact_id uuid not null references crm_contacts(id),
      kind text not null,
      body text check (body not like '%fixture failure marker%'),
      actor_id uuid,
      data jsonb not null default '{}',
      occurred_at timestamptz not null default now(),
      created_at timestamptz not null default now()
    );
    create table public_rate_limits (
      bucket text primary key,
      window_start timestamptz not null,
      hits int not null
    );
    do $$
    declare relation text;
    begin
      foreach relation in array array['parties', 'crm_contacts', 'crm_contact_identities', 'crm_activities']
      loop
        execute format('alter table %I enable row level security', relation);
        execute format('alter table %I force row level security', relation);
        execute format('grant select, insert, update on %I to app_ledger', relation);
        execute format('create policy tenant_scope on %I using
          (org_id = current_setting(''app.current_org_id'', true))', relation);
      end loop;
    end $$;
    insert into organizations (id) values ('${org}'), ('${otherOrg}');
    insert into crm_contacts (id, org_id, display_name, owner_id, custom_fields) values
      ('${existingId}', '${org}', 'Existing Customer', '${otherContactId}',
        '{"email":"Existing@Example.test","phone":"51987654321","private":"keep"}'),
      ('${otherContactId}', '${otherOrg}', 'Other Organization Customer', null,
        '{"email":"demo@example.test","private":"keep"}');
    -- The feed query names the Stock count tables for every reader; they stay empty here.
    create table app_modules (org_id text, module_id text, enabled boolean);
    create table stk_warehouses (org_id text, id uuid, archived_at timestamptz);
    create table stk_count_schedules (org_id text, id uuid, enabled boolean);
    create table stk_count_occurrences (
      org_id text, id uuid, schedule_id uuid, warehouse_id uuid, confirmed_at timestamptz
    );
    grant select on app_modules, stk_warehouses, stk_count_schedules, stk_count_occurrences
      to app_ledger;
  `);
  await client.exec(
    await readFile(
      new URL(
        '../../../../../supabase/migrations/20261011100000_app_notifications.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
});

afterAll(async () => {
  await client?.close();
});

function submit(body: unknown, token = key) {
  return POST({
    request: new Request('https://hub.example.test/api/internal/lead-intake', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    }),
  } as Parameters<typeof POST>[0]);
}

async function expectSaved(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  await expect(response.json()).resolves.toEqual({
    ok: true,
    bookingRef: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
}

describe('marketing contact intake against disposable PostgreSQL', () => {
  it('saves a contact, a real phone field and the message in the configured organization', async () => {
    await expectSaved(await submit(firstLead));
    const { rows } = await client.query(
      `
      select c.org_id, c.display_name, c.custom_fields, a.kind, a.body, a.data
      from crm_contacts c join crm_activities a on a.contact_id = c.id
      where c.custom_fields->>'email' = $1
    `,
      [firstLead.email],
    );
    expect(rows).toEqual([
      {
        org_id: org,
        display_name: firstLead.name,
        custom_fields: {
          email: firstLead.email,
          telefono: '51912345678',
          company: firstLead.company,
        },
        kind: 'note',
        body: `Envío del formulario de contacto del sitio web (sin verificar)\n\n${firstLead.message}`,
        data: { source: 'site_contact_form' },
      },
    ]);
    const identities = await client.query(
      `
      select channel, external_id from crm_contact_identities where org_id = $1 order by channel
    `,
      [org],
    );
    expect(identities.rows).toEqual([{ channel: 'email', external_id: firstLead.email }]);
  });

  it('matches repeated email case-insensitively and keeps submitted changes in the note only', async () => {
    const email = 'repeat@example.test';
    const followUp = {
      name: 'Changed Name',
      phone: '+51 987 654 320',
      company: 'Changed Studio',
      message: 'One follow-up.',
    };
    await expectSaved(await submit({ ...firstLead, email, phone: '' }));
    const oldNote = 'Contact form submission from the website (unverified)';
    await client.query(
      `update crm_activities set body = $1 where contact_id =
        (select id from crm_contacts where org_id = $2 and custom_fields->>'email' = $3)`,
      [oldNote, org, email],
    );
    await expectSaved(
      await submit({
        ...firstLead,
        ...followUp,
        email: email.toUpperCase(),
      }),
    );
    const { rows } = await client.query(
      `
      select c.display_name, c.custom_fields, count(a.id)::int as entries
      from crm_contacts c join crm_activities a on a.contact_id = c.id
      where c.org_id = $1 and c.custom_fields->>'email' = $2
      group by c.id
    `,
      [org, email],
    );
    expect(rows).toEqual([
      {
        display_name: firstLead.name,
        custom_fields: { email, company: firstLead.company },
        entries: 2,
      },
    ]);
    const { rows: notes } = await client.query<{ body: string }>(
      `
      select a.body from crm_activities a join crm_contacts c on c.id = a.contact_id
      where c.org_id = $1 and c.custom_fields->>'email' = $2 and a.body like $3
    `,
      [org, email, '%' + followUp.message + '%'],
    );
    expect(notes).toHaveLength(1);
    const previous = await client.query<{ body: string }>(
      `select a.body from crm_activities a join crm_contacts c on c.id = a.contact_id
       where c.org_id = $1 and c.custom_fields->>'email' = $2 and a.body = $3`,
      [org, email, oldNote],
    );
    expect(previous.rows).toEqual([{ body: oldNote }]);
    expect(notes[0].body).toContain('Nombre enviado: ' + followUp.name);
    expect(notes[0].body).toContain('Teléfono enviado: ' + followUp.phone);
    expect(notes[0].body).toContain('Empresa enviada: ' + followUp.company);
  });

  it('preserves the full established contact row and its identities on an email match', async () => {
    const original = await client.query('select * from crm_contacts where id = $1', [existingId]);
    const originalIdentities = await client.query(
      'select * from crm_contact_identities where contact_id = $1',
      [existingId],
    );
    await expectSaved(await submit({ ...firstLead, email: 'existing@example.test' }));
    expect(
      (await client.query('select * from crm_contacts where id = $1', [existingId])).rows,
    ).toEqual(original.rows);
    expect(
      (
        await client.query('select * from crm_contact_identities where contact_id = $1', [
          existingId,
        ])
      ).rows,
    ).toEqual(originalIdentities.rows);
    expect(
      (await client.query('select body from crm_activities where contact_id = $1', [existingId]))
        .rows,
    ).toEqual([{ body: expect.stringContaining(firstLead.message) }]);
  });

  it('moves a deleted contact email reservation to one new contact without restoring the old record', async () => {
    const email = 'deleted@example.test';
    const {
      rows: [deleted],
    } = await client.query<{ id: string }>(
      "insert into crm_contacts (org_id, display_name, deleted_at) values ($1, 'Deleted fixture', now()) returning id",
      [org],
    );
    await client.query(
      "insert into crm_contact_identities (org_id, contact_id, channel, external_id) values ($1, $2, 'email', $3)",
      [org, deleted.id, email],
    );
    const original = (await client.query('select * from crm_contacts where id = $1', [deleted.id]))
      .rows;
    await expectSaved(await submit({ ...firstLead, email, phone: '' }));
    await expectSaved(await submit({ ...firstLead, email: email.toUpperCase(), phone: '' }));

    expect(
      (await client.query('select * from crm_contacts where id = $1', [deleted.id])).rows,
    ).toEqual(original);
    const { rows } = await client.query(
      `
      select c.display_name, c.deleted_at, count(a.id)::int as notes
      from crm_contact_identities i join crm_contacts c on c.id = i.contact_id
        left join crm_activities a on a.contact_id = c.id
      where i.org_id = $1 and i.channel = 'email' and i.external_id = $2
      group by c.id
    `,
      [org, email],
    );
    expect(rows).toEqual([{ display_name: firstLead.name, deleted_at: null, notes: 2 }]);
  });

  it('puts a message on the oldest active contact when more than one record has the email', async () => {
    const email = 'duplicate@example.test';
    const {
      rows: [newer, older],
    } = await client.query<{ id: string }>(
      `
      insert into crm_contacts (org_id, display_name, created_at, custom_fields)
      values ($1, 'Newer fixture', '2020-01-02', jsonb_build_object('email', $2::text)),
        ($1, 'Older fixture', '2020-01-01', jsonb_build_object('correo', $2::text))
      returning id
    `,
      [org, email],
    );
    const ids = [newer.id, older.id];
    const original = (
      await client.query('select * from crm_contacts where id = any($1) order by id', [ids])
    ).rows;
    await expectSaved(await submit({ ...firstLead, email }));
    expect(
      (await client.query('select * from crm_contacts where id = any($1) order by id', [ids])).rows,
    ).toEqual(original);
    expect(
      (
        await client.query(
          'select contact_id, body from crm_activities where contact_id = any($1)',
          [ids],
        )
      ).rows,
    ).toEqual([{ contact_id: older.id, body: expect.stringContaining(firstLead.message) }]);
  });

  it('keeps an unparseable phone in the submitted note and never discards the enquiry', async () => {
    const email = 'odd-phone@example.test';
    const phone = '912345678 / 987654321 (WhatsApp)';
    await expectSaved(await submit({ ...firstLead, email, phone }));
    const { rows } = await client.query(
      `
      select c.custom_fields->>'telefono' as phone, a.body
      from crm_contacts c join crm_activities a on a.contact_id = c.id
      where c.org_id = $1 and c.custom_fields->>'email' = $2
    `,
      [org, email],
    );
    expect(rows).toEqual([{ phone: null, body: expect.stringContaining(phone) }]);
    expect((rows[0] as { body: string }).body).toContain(firstLead.message);
  });

  it('leaves the phone identity available to the existing WhatsApp contact', async () => {
    const email = 'phone-reservation@example.test';
    const phone = '51987654321';
    await client.query(
      "insert into crm_contact_identities (org_id, contact_id, channel, external_id) values ($1, $2, 'whatsapp', $3)",
      [org, existingId, phone],
    );
    await expectSaved(await submit({ ...firstLead, email, phone: '+51 987 654 321' }));
    expect(
      (
        await client.query(
          "select contact_id from crm_contact_identities where org_id = $1 and channel = 'phone' and external_id = $2",
          [org, phone],
        )
      ).rows,
    ).toEqual([]);
    // This is the identity insert used by the CRM contact edit path.
    await expect(
      client.query(
        "insert into crm_contact_identities (org_id, contact_id, channel, external_id) values ($1, $2, 'phone', $3)",
        [org, existingId, phone],
      ),
    ).resolves.toBeDefined();
  });

  it('makes a formatted phone searchable through the CRM telefono field', async () => {
    const email = 'searchable-phone@example.test';
    await expectSaved(await submit({ ...firstLead, email, phone: '+51 912–345–678' }));
    const { rows } = await client.query(
      `
      select custom_fields->>'email' as email from crm_contacts
      where org_id = $1 and custom_fields->>'telefono' like $2
    `,
      [org, '51912345678%'],
    );
    expect(rows).toContainEqual({ email });
  });

  it('accepts common dot-atom email characters and rejects a trailing dot before the at-sign', async () => {
    await expectSaved(await submit({ ...firstLead, email: '  Ana&Co@Example.Test  ', phone: '' }));
    const valid = await client.query(
      "select external_id from crm_contact_identities where org_id = $1 and external_id = 'ana&co@example.test'",
      [org],
    );
    expect(valid.rows).toEqual([{ external_id: 'ana&co@example.test' }]);
    expect((await submit({ ...firstLead, email: 'ana.@example.test' })).status).toBe(400);
  });

  it('notifies managers of the configured organization for both contacts and repeats only', async () => {
    const email = 'notice@example.test';
    const db = getCoreDb();
    const ownCtx = { db, tenantId: org, profileId: managerId };
    const otherCtx = { db, tenantId: otherOrg, profileId: otherManagerId };
    const withoutCapability = { db, tenantId: org, profileId: otherContactId };
    const opts = { kinds: [contactNotice], limit: 100 };
    const previous = await listFeed(ownCtx, opts);
    await expectSaved(await submit({ ...firstLead, email, phone: '' }));
    await expectSaved(
      await submit({ ...firstLead, email, phone: '', message: 'Follow-up for staff' }),
    );
    const {
      rows: [contact],
    } = await client.query<{ id: string }>(
      "select id from crm_contacts where org_id = $1 and custom_fields->>'email' = $2",
      [org, email],
    );
    const own = await listFeed(ownCtx, opts);
    const received = own.items.filter((item) => !previous.items.some(({ id }) => id === item.id));
    expect(received).toHaveLength(2);
    expect(
      received.every((item) => item.scope === 'role' && item.href === '/crm/' + contact.id),
    ).toBe(true);
    expect(JSON.stringify(received)).not.toContain('Follow-up for staff');
    expect((await listFeed(otherCtx, opts)).items).toEqual([]);
    expect((await listFeed(withoutCapability, opts)).items).toEqual([]);
  });

  it('keeps the saved enquiry when writing its notification fails', async () => {
    const email = 'notice-failure@example.test';
    await client.exec(
      "alter table app_notifications add constraint reject_notice_fixture check (kind <> 'crm.site_contact_form') not valid",
    );
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expectSaved(await submit({ ...firstLead, email }));
      expect(log.mock.calls).toEqual([
        ['[lead-intake] could not notify about website submission', '23514'],
      ]);
    } finally {
      log.mockRestore();
      await client.exec('alter table app_notifications drop constraint reject_notice_fixture');
    }
    expect(
      (
        await client.query(
          `
      select a.body from crm_activities a join crm_contacts c on c.id = a.contact_id
      where c.org_id = $1 and c.custom_fields->>'email' = $2
    `,
          [org, email],
        )
      ).rows,
    ).toEqual([{ body: expect.stringContaining(firstLead.message) }]);
  });

  it('does not accept a caller-selected organization or contact id, and never touches the other tenant', async () => {
    const response = await submit({ ...firstLead, orgId: otherOrg, contactId: otherContactId });
    expect(response.status).toBe(400);
    expect(
      (await client.query('select * from crm_activities where org_id = $1', [otherOrg])).rows,
    ).toEqual([]);
    expect(
      (
        await client.query('select display_name, custom_fields from crm_contacts where id = $1', [
          otherContactId,
        ])
      ).rows,
    ).toEqual([
      {
        display_name: 'Other Organization Customer',
        custom_fields: { email: firstLead.email, private: 'keep' },
      },
    ]);
  });

  it('rolls back both contact and identities if saving the message fails', async () => {
    const email = 'atomicity@example.test';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await submit({ ...firstLead, email, message: 'fixture failure marker' });
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: 'intake_unavailable' });
      expect(log.mock.calls).toEqual([
        ['[lead-intake] could not save website submission', '23514'],
      ]);
    } finally {
      log.mockRestore();
    }
    expect(
      (
        await client.query("select id from crm_contacts where custom_fields->>'email' = $1", [
          email,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (await client.query('select id from crm_contact_identities where external_id = $1', [email]))
        .rows,
    ).toEqual([]);
  });

  it('refuses missing settings and the wrong key with explicit statuses', async () => {
    const wrongKey = await submit(firstLead, 'b'.repeat(43));
    expect(wrongKey.status).toBe(401);
    const savedOrg = env.HUB_LEAD_INTAKE_ORG_ID;
    delete env.HUB_LEAD_INTAKE_ORG_ID;
    try {
      const response = await submit(firstLead);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: 'intake_not_configured' });
    } finally {
      env.HUB_LEAD_INTAKE_ORG_ID = savedOrg;
    }
  });

  it('enforces the shared authenticated limit before touching contacts', async () => {
    await client.query('update public_rate_limits set hits = 60, window_start = now()');
    try {
      const response = await submit({ ...firstLead, email: 'limited@example.test' });
      expect(response.status).toBe(429);
      expect(
        (
          await client.query(
            "select id from crm_contacts where custom_fields->>'email' = 'limited@example.test'",
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await client.query('delete from public_rate_limits');
    }
  });
});

it('returns a different opaque receipt for each saved submission of the same email', async () => {
  const body = { ...firstLead, email: 'receipt@example.test' };
  const first = await (await submit(body)).json();
  const second = await (await submit(body)).json();
  expect(first).toEqual({ ok: true, bookingRef: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(second).toEqual({ ok: true, bookingRef: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(first.bookingRef).not.toBe(second.bookingRef);
});

it('resolves the saved email contact even when another contact owns the submitted phone', async () => {
  const phone = '+51 953 456 789';
  const [{ id: phoneContact }] = (
    await client.query<{ id: string }>(
      'insert into crm_contacts (org_id, display_name) values ($1, $2) returning id',
      [org, 'Phone Match'],
    )
  ).rows;
  await client.query(
    "insert into crm_contact_identities (org_id, contact_id, channel, external_id) values ($1,$2,'whatsapp',$3)",
    [org, phoneContact, '+51953456789'],
  );

  const { bookingRef } = await (
    await submit({ ...firstLead, email: 'existing@example.test', phone })
  ).json();
  const ctx = { db: getCoreDb(), tenantId: org };
  await expect(siteLeadBookingContact(ctx, bookingRef)).resolves.toMatchObject({
    id: existingId,
    email: 'Existing@Example.test',
    phone: '51987654321',
  });
  await expect(
    siteLeadBookingContact({ ...ctx, tenantId: otherOrg }, bookingRef),
  ).resolves.toBeNull();

  await client.query(
    "update crm_activities set created_at = now() - interval '31 minutes' where id = $1",
    [bookingRef],
  );
  await expect(siteLeadBookingContact(ctx, bookingRef)).resolves.toBeNull();
});

it('resolves the organization’s party email and WhatsApp identity for a linked contact', async () => {
  const email = 'party-booking@example.test';
  const [{ id: partyId }] = (
    await client.query<{ id: string }>(
      'insert into parties (id, org_id, email, phone9) values (gen_random_uuid(), $1, $2, $3) returning id',
      [org, email, '921234567'],
    )
  ).rows;
  const [{ id: contactId }] = (
    await client.query<{ id: string }>(
      'insert into crm_contacts (org_id, party_id, display_name) values ($1, $2, $3) returning id',
      [org, partyId, 'Linked Customer'],
    )
  ).rows;
  await client.query(
    "insert into crm_contact_identities (org_id, contact_id, channel, external_id) values ($1, $2, 'whatsapp', $3)",
    [org, contactId, '51912345678@s.whatsapp.net'],
  );

  const { bookingRef } = await (await submit({ ...firstLead, email, phone: '' })).json();
  await expect(
    siteLeadBookingContact({ db: getCoreDb(), tenantId: org }, bookingRef),
  ).resolves.toMatchObject({
    id: contactId,
    email,
    phone: '51912345678',
  });
});

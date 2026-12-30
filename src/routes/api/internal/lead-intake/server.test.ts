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

import { POST } from './+server';

const org = '0c0cd06e-c19b-45fa-af06-39f940b0721c';
const otherOrg = '37c3cf6b-e0c5-4b0e-81e9-ec857ff9d8dc';
const existingId = '9523fb8c-ec48-486f-8d36-c712f98dfa6c';
const otherContactId = '5659d38d-b2be-4a9e-b618-8a8f518e9b81';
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
    create table parties (id uuid primary key, org_id text not null, email text);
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
        execute format('grant select, insert on %I to app_ledger', relation);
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
  `);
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
  await expect(response.json()).resolves.toEqual({ ok: true });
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
        custom_fields: { email: firstLead.email, phone: '51912345678', company: firstLead.company },
        kind: 'note',
        body: expect.stringContaining(firstLead.message),
        data: { source: 'site_contact_form' },
      },
    ]);
    const identities = await client.query(
      `
      select channel, external_id from crm_contact_identities where org_id = $1 order by channel
    `,
      [org],
    );
    expect(identities.rows).toEqual([
      { channel: 'email', external_id: firstLead.email },
      { channel: 'phone', external_id: '51912345678' },
    ]);
  });

  it('matches repeated email case-insensitively and appends the new message', async () => {
    const email = 'repeat@example.test';
    await expectSaved(await submit({ ...firstLead, email, phone: '' }));
    await expectSaved(
      await submit({
        ...firstLead,
        email: email.toUpperCase(),
        name: 'Changed Name',
        message: 'One follow-up.',
      }),
    );
    const { rows } = await client.query(
      `
      select c.display_name, count(a.id)::int as entries
      from crm_contacts c join crm_activities a on a.contact_id = c.id
      where c.org_id = $1 and c.custom_fields->>'email' = $2
      group by c.id
    `,
      [org, email],
    );
    expect(rows).toEqual([{ display_name: firstLead.name, entries: 2 }]);
    expect(
      (await client.query("select body from crm_activities where body like '%One follow-up.%'"))
        .rows,
    ).toHaveLength(1);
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
      expect(log).toHaveBeenCalledWith('[lead-intake] could not save website submission');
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

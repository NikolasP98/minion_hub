import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as pgSchema from '@minion-stack/db/pg';
import { configureCache, createBackend } from '@minion-stack/cache';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openOperatorNativeChild } from '$server/test-utils/operator-native-child';
import type { CoreCtx } from '$server/auth/core-ctx';

let ctx: CoreCtx;
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ctx }));
const { PUT } = await import('../../routes/api/modules/+server');

const migration = (name: string) =>
  readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), 'utf8');

describe('app_modules changed broadcast against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof openOperatorNativeChild>>;
  const org = randomUUID();
  const otherOrg = randomUUID();
  const [reader, admin, noCrm, outsider] = Array.from({ length: 4 }, () => randomUUID());
  const topic = (profile: string) => `org:${org}:crm-messages:v1:${profile}`;

  const sent = async () =>
    (
      await fixture.owner<{ event: string; topic: string; payload: unknown; private: boolean }[]>`
        select event, topic, payload, private from realtime.messages
        where event = 'modules.changed' order by topic`
    ).map((row) => ({ ...row }));

  beforeAll(async () => {
    fixture = await openOperatorNativeChild('modules');
    const owner = fixture.owner;
    // The Realtime database boundary only, not a socket: realtime.send queues
    // the trigger's output in the same transaction, like the hosted function.
    await owner.unsafe(`
      create schema if not exists realtime;
      create table realtime.messages (
        payload jsonb, event text, topic text, private boolean, extension text default 'broadcast'
      );
      alter table realtime.messages enable row level security;
      create function realtime.topic() returns text language sql stable
        as $$ select current_setting('fixture.topic', true) $$;
      create function realtime.send(jsonb, text, text, boolean) returns void language sql
        as $$ insert into realtime.messages(payload, event, topic, private) values ($1, $2, $3, $4) $$;
      do $$ begin execute format('create table realtime.%I ()',
        'messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')); end $$;
    `);
    await owner.unsafe(migration('20261209120000_crm_message_broadcast.sql'));
    await owner.unsafe(migration('20261212120000_app_modules_changed_broadcast.sql'));

    await owner`insert into organizations (id,name,kind) values
      (${org},'Modules fixture','business'),(${otherOrg},'Other fixture','business')`;
    for (const [id, role] of [
      [reader, 'user'],
      [admin, 'admin'],
      [noCrm, 'user'],
      [outsider, 'user'],
    ]) {
      await owner`insert into auth.users (id,email) values (${id},${`${id}@invalid.test`})`;
      await owner`insert into profiles (id,email,role) values (${id},${`${id}@invalid.test`},${role})`;
    }
    for (const [key, rank] of [
      ['staff', 40],
      ['viewer', 10],
    ] as const) {
      await owner`insert into permission_roles (key,name,rank) values (${key},${key},${rank}) on conflict do nothing`;
    }
    await owner`insert into organization_members (organization_id,profile_id,role) values
      (${org},${reader},'member'),(${org},${admin},'member'),(${org},${noCrm},'member'),
      (${otherOrg},${outsider},'member')`;
    await owner`insert into member_roles (org_id,profile_id,role_key) values
      (${org},${reader},'staff'),(${org},${admin},'viewer'),(${org},${noCrm},'viewer'),
      (${otherOrg},${outsider},'staff')`;
    await owner`insert into permission_rules (org_id,role_key,module,can_view) values
      (${org},'staff','crm',true),(${org},'viewer','crm',false),(${otherOrg},'staff','crm',true)`;

    configureCache({
      namespace: 'app-modules-broadcast-fixture',
      backend: createBackend({ backend: 'memory' }),
    });
    ctx = {
      db: drizzle(owner, { schema: pgSchema }) as unknown as CoreCtx['db'],
      tenantId: org,
      profileId: admin,
    };
  }, 180_000);

  afterAll(async () => {
    await fixture?.close();
  });

  const clear = () => fixture.owner`delete from realtime.messages`;
  const expectedTopics = () => [topic(admin), topic(reader)].sort();

  it('sends {version:1} to each CRM-eligible profile of the written org on a committed insert', async () => {
    await clear();
    await fixture.owner`insert into app_modules (org_id,module_id,enabled) values (${org},'pos',true)`;
    const rows = await sent();
    // The platform admin (profiles.role) is CRM-eligible; the viewer without crm view is not.
    expect(rows.map((r) => r.topic)).toEqual(expectedTopics());
    for (const row of rows) expect(row).toMatchObject({ payload: { version: 1 }, private: true });
    expect(rows.some((r) => r.topic.includes(otherOrg) || r.topic.endsWith(noCrm))).toBe(false);
  });

  it('sends nothing when the writing transaction rolls back', async () => {
    await clear();
    await fixture.owner
      .begin(async (tx) => {
        await tx`update app_modules set enabled = false where org_id = ${org} and module_id = 'pos'`;
        throw new Error('roll back');
      })
      .catch(() => undefined);
    expect(await sent()).toEqual([]);
    const [row] =
      await fixture.owner`select enabled from app_modules where org_id=${org} and module_id='pos'`;
    expect(row?.enabled).toBe(true);
  });

  it('skips an unchanged row and sends on an enablement update and on delete', async () => {
    await clear();
    await fixture.owner`insert into app_modules (org_id,module_id,enabled) values (${org},'pos',true)
      on conflict (org_id,module_id) do update set enabled = excluded.enabled, updated_at = now()`;
    expect(await sent()).toEqual([]);

    await fixture.owner`update app_modules set enabled = false where org_id=${org} and module_id='pos'`;
    expect((await sent()).map((r) => r.topic)).toEqual(expectedTopics());

    await clear();
    await fixture.owner`delete from app_modules where org_id=${org} and module_id='pos'`;
    expect((await sent()).map((r) => r.topic)).toEqual(expectedTopics());
  });

  it('keeps the module write and logs a warning when the publisher fails', async () => {
    await clear();
    await fixture.owner.unsafe(`create or replace function realtime.send(jsonb, text, text, boolean)
      returns void language plpgsql as $$ begin raise exception 'injected publish failure'; end $$`);
    const warnings: string[] = [];
    const listener = fixture.url.href;
    const postgres = (await import('postgres')).default;
    const writer = postgres(listener, {
      max: 1,
      prepare: false,
      onnotice: (notice) => warnings.push(String(notice.message)),
    });
    try {
      await writer`insert into app_modules (org_id,module_id,enabled) values (${org},'pos',false)`;
    } finally {
      await writer.end({ timeout: 5 });
    }
    const [row] =
      await fixture.owner`select enabled from app_modules where org_id=${org} and module_id='pos'`;
    expect(row?.enabled).toBe(false);
    expect(await sent()).toEqual([]);
    expect(warnings.join('\n')).toContain('modules.changed publish failed');
  });

  it('PUT /api/modules still succeeds when only the publish fails, then publishes once it works', async () => {
    await clear();
    const put = (enabled: boolean) =>
      PUT({
        locals: { user: { id: admin, supabaseId: admin, role: 'admin' } },
        request: new Request('http://localhost/api/modules', {
          method: 'PUT',
          body: JSON.stringify({ moduleId: 'pos', enabled }),
        }),
      } as never);

    const failed = await put(true);
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({ ok: true });
    const [row] =
      await fixture.owner`select enabled from app_modules where org_id=${org} and module_id='pos'`;
    expect(row?.enabled).toBe(true);
    expect(await sent()).toEqual([]);

    await fixture.owner.unsafe(`create or replace function realtime.send(jsonb, text, text, boolean)
      returns void language sql
      as $$ insert into realtime.messages(payload, event, topic, private) values ($1, $2, $3, $4) $$`);
    const ok = await put(false);
    expect(ok.status).toBe(200);
    expect((await sent()).map((r) => r.topic)).toEqual(expectedTopics());
  });
});

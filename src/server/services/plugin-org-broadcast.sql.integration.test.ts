import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { isLoopbackHostname } from '../../../scripts/qa/backend';

const url = testDatabaseUrl();

describe.skipIf(!url)('plugin switch broadcast against local QA PostgreSQL', () => {
  if (!url) return;
  if (!isLoopbackHostname(new URL(url).hostname))
    throw new Error('Plugin broadcast proof requires local QA');
  const db = postgres(url, { max: 1, prepare: false });
  afterAll(() => db.end());

  it('routes changes to eligible profiles, skips no-ops, and preserves revisions on publish failure', async () => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    const gwA = randomUUID();
    const gwB = randomUUID();
    const memberA = randomUUID();
    const memberB = randomUUID();
    const nonCrm = randomUUID();
    const rolledBack = Symbol('fixture rolled back');
    try {
      await db.begin(async (tx) => {
        // Capture the installed trigger's send boundary for this transaction,
        // without taking ownership of the local Realtime stack's function.
        const [realtime] = await tx`select to_regclass('realtime.messages_' ||
          to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is not null as ready`;
        expect(
          realtime.ready,
          'The local QA Realtime stack must have its daily message partition',
        ).toBe(true);
        await tx.unsafe(`create temp table plugin_hint_log(payload jsonb, event text, topic text, private boolean);
          create function pg_temp.spec208_fixture_send(payload jsonb, event text, topic text, private boolean)
          returns void language plpgsql set search_path = '' as $$ begin
            if current_setting('fixture.plugin_hint_fails', true) = 'yes' then raise exception 'fixture publish failure'; end if;
            insert into pg_temp.plugin_hint_log values (payload, event, topic, private);
          end $$;`);
        const [installed] = await tx<{ definition: string }[]>`select
          pg_get_functiondef('public.hub_broadcast_plugin_org_disabled_changed()'::regprocedure) as definition`;
        expect(installed.definition).toContain('realtime.send(');
        await tx.unsafe(
          installed.definition.replace('realtime.send(', 'pg_temp.spec208_fixture_send('),
        );
        await tx`insert into organizations(id,name,kind) values (${orgA},'Plugin proof A','business'),(${orgB},'Plugin proof B','business')`;
        await tx`insert into gateway (id, org_id, name, url, auth_mode, channel) values
          (${gwA},${orgA},'Plugin proof','ws://127.0.0.1:19991','token','dev'),
          (${gwB},${orgB},'Plugin proof','ws://127.0.0.1:19991','token','dev')`;
        for (const [orgId, profile, canView] of [
          [orgA, memberA, true],
          [orgB, memberB, true],
          [orgA, nonCrm, false],
        ] as const) {
          const email = `${profile}@invalid.test`;
          await tx`insert into auth.users (id,email) values (${profile},${email})`;
          await tx`insert into profiles (id,email,role) values (${profile},${email},'user')`;
          await tx`insert into organization_members (organization_id,profile_id,role) values (${orgId},${profile},'member')`;
          const role = canView ? 'staff' : 'viewer';
          await tx`insert into permission_roles(key,name,rank) values (${role},${role},20) on conflict do nothing`;
          await tx`insert into member_roles (org_id,profile_id,role_key) values (${orgId},${profile},${role})`;
          await tx`insert into permission_rules (org_id,role_key,module,can_view) values (${orgId},${role},'crm',${canView})`;
        }
        const hints = () => tx`select * from pg_temp.plugin_hint_log order by topic`;
        const hint = (org: string, profile: string) => ({
          event: 'plugins.changed',
          topic: `org:${org}:crm-messages:v1:${profile}`,
          payload: { version: 1 },
          private: true,
        });
        const clear = () => tx`delete from pg_temp.plugin_hint_log`;

        await tx`insert into plugin_org_disabled(org_id,gateway_id,plugin_id,disabled) values (${orgA},${gwA},'whatsapp',true)`;
        expect(await hints()).toEqual([hint(orgA, memberA)]);
        await clear();
        await tx`update plugin_org_disabled set updated_at = now() where org_id = ${orgA}`;
        expect(await hints()).toEqual([]);

        await tx`update plugin_org_disabled set org_id = ${orgB}, gateway_id = ${gwB} where org_id = ${orgA}`;
        expect(await hints()).toEqual(
          [hint(orgA, memberA), hint(orgB, memberB)].sort((a, b) => a.topic.localeCompare(b.topic)),
        );
        await clear();
        await tx`delete from plugin_org_disabled where org_id = ${orgB}`;
        expect(await hints()).toEqual([hint(orgB, memberB)]);

        await clear();
        await tx`select set_config('fixture.plugin_hint_fails', 'yes', true)`;
        await tx`insert into plugin_org_disabled(org_id,gateway_id,plugin_id,disabled) values (${orgA},${gwA},'whatsapp',true)`;
        await tx`set constraints all immediate`;
        expect(await hints()).toEqual([]);
        expect(await tx`select disabled from plugin_org_disabled where org_id = ${orgA}`).toEqual([
          { disabled: true },
        ]);
        const [revision] =
          await tx`select revision::int as revision from gateway_org_revision where org_id = ${orgA} and gateway_id = ${gwA}`;
        expect(revision.revision).toBeGreaterThanOrEqual(3);
        throw rolledBack;
      });
    } catch (cause) {
      if (cause !== rolledBack) throw cause;
    }
  });
});

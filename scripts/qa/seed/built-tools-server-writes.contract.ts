import { createClient } from '@supabase/supabase-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as tools from '../../../src/routes/api/builder/tools/+server';
import * as tool from '../../../src/routes/api/builder/tools/[id]/+server';
import { testDatabaseUrl } from '../../../src/server/test-utils/test-db-url';
import { validateQaDatabaseUrl } from '../qa-database-guard';
import { personaEmail, QA_PASSWORD } from './ids';
import { ORG_BUSINESS } from './tenancy';

export function registerBuiltToolsServerWrites() {
  const dbUrl = testDatabaseUrl();

  describe.skipIf(!dbUrl)('Server-owned built tools', () => {
    let sql: ReturnType<typeof postgres>;

    beforeAll(async () => {
      sql = postgres(validateQaDatabaseUrl(dbUrl, { allowPort: true }).href, { prepare: false });
      const [database] = await sql`
      select shobj_description(oid, 'pg_database') as marker
      from pg_database where datname = current_database()
    `;
      expect(database?.marker).toBe('minion-hub-qa:v1');
    });

    afterAll(async () => {
      await sql?.end();
    });

    it('refuses Data API inserts and edits while Hub handlers can create, read, edit and delete', async () => {
      const rights = await sql`
      select role, privilege
      from unnest(array['anon', 'authenticated']) as roles(role)
      cross join unnest(array[
        'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRIGGER', 'TRUNCATE', 'REFERENCES', 'MAINTAIN'
      ]) as privileges(privilege)
      where has_table_privilege(role, 'public.built_tools', privilege)
      order by role, privilege
    `;
      expect(rights, 'built tools client privileges').toEqual([]);

      const apiUrl = process.env.PUBLIC_SUPABASE_URL!;
      const session = createClient(apiUrl, process.env.PUBLIC_SUPABASE_ANON_KEY!, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const login = await session.auth.signInWithPassword({
        email: personaEmail('tenancy.user.staff'),
        password: QA_PASSWORD,
      });
      expect(login.error).toBeNull();
      const membership = await sql`
      select 1 from public.organization_members
      where organization_id = ${ORG_BUSINESS}::uuid and profile_id = ${login.data.user!.id}::uuid
    `;
      expect(membership).toHaveLength(1);

      const [owner] = await sql`
      select p.id from public.profiles p
      join public.organization_members m on m.profile_id = p.id
      where p.email = ${personaEmail('tenancy.user.owner')}
        and m.organization_id = ${ORG_BUSINESS}::uuid and m.role = 'owner'
    `;
      expect(owner).toBeDefined();

      function event(method: string, id?: string, body?: unknown) {
        return {
          locals: {
            user: { id: owner.id, supabaseId: owner.id, role: 'user' },
            tenantCtx: { tenantId: ORG_BUSINESS },
          },
          params: { id },
          request: new Request('http://localhost/api/builder/tools', {
            method,
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        } as Parameters<typeof tool.PUT>[0];
      }

      const created = await tools.POST(event('POST', undefined, { name: 'QA server tool' }));
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      try {
        const deniedId = crypto.randomUUID();
        const insert = await session.from('built_tools').insert({
          id: deniedId,
          name: 'QA direct insert',
          tenant_id: ORG_BUSINESS,
        });
        const update = await session
          .from('built_tools')
          .update({ name: 'QA direct edit' })
          .eq('id', id);
        expect(insert.error?.code).toBe('42501');
        expect(update.error?.code).toBe('42501');
        expect(
          await sql`select id, name from public.built_tools where id in (${id}, ${deniedId})`,
        ).toEqual([{ id, name: 'QA server tool' }]);

        const result = await tool.PUT(event('PUT', id, { name: 'QA server edit' }));
        expect(result.status).toBe(200);
        const published = await tool.PUT(event('PUT', id, { action: 'publish' }));
        expect(published.status).toBe(200);
        const read = await tool.GET(event('GET', id));
        expect(await read.json()).toMatchObject({
          tool: { id, name: 'QA server edit', status: 'published' },
        });
        const list = await tools.GET(event('GET'));
        expect(await list.json()).toMatchObject({
          tools: expect.arrayContaining([expect.objectContaining({ id })]),
        });
      } finally {
        const removed = await tool.DELETE(event('DELETE', id));
        expect(removed.status).toBe(200);
      }
      expect(await sql`select id from public.built_tools where id = ${id}`).toEqual([]);
    });
  });
}

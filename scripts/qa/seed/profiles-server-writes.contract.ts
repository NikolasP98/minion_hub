import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncGoogleLogin } from '../../../src/server/auth/identity-sync';
import { readNotificationProjectionCatalog } from '../../../src/server/services/notifications/projection/catalog-admission';
import { notificationProjectionCatalogMatches } from '../../../src/server/services/notifications/projection/catalog-fingerprint';
import { testDatabaseUrl } from '../../../src/server/test-utils/test-db-url';
import { PATCH as editProfile } from '../../../src/routes/api/me/+server';
import { PATCH as editUser } from '../../../src/routes/api/users/[id]/+server';
import { actions as onboarding } from '../../../src/routes/onboarding/+page.server';
import { validateQaDatabaseUrl } from '../qa-database-guard';
import { QA_PASSWORD } from './ids';
import { ORG_BUSINESS } from './tenancy';

export function registerProfilesServerWrites() {
  const dbUrl = testDatabaseUrl();

  describe.skipIf(!dbUrl)('Server-owned profiles', () => {
    const email = `qa-profile-${crypto.randomUUID()}@example.test`;
    let sql: ReturnType<typeof postgres>;
    let service: SupabaseClient;
    let session: SupabaseClient;
    let id: string | undefined;

    async function readProfile() {
      const [profile] = await sql`select * from public.profiles where id = ${id!}::uuid`;
      expect(profile).toBeDefined();
      return profile;
    }

    beforeAll(async () => {
      const apiUrl = process.env.PUBLIC_SUPABASE_URL!;
      const options = { auth: { persistSession: false, autoRefreshToken: false } };
      sql = postgres(validateQaDatabaseUrl(dbUrl, { allowPort: true }).href, { prepare: false });
      const [database] = await sql`
      select shobj_description(oid, 'pg_database') as marker
      from pg_database where datname = current_database()
    `;
      expect(database?.marker).toBe('minion-hub-qa:v1');
      service = createClient(apiUrl, process.env.SUPABASE_SERVICE_ROLE_KEY!, options);
      session = createClient(apiUrl, process.env.PUBLIC_SUPABASE_ANON_KEY!, options);
      const { data, error } = await service.auth.admin.createUser({
        email,
        password: QA_PASSWORD,
        email_confirm: true,
        user_metadata: { full_name: 'QA Profile' },
      });
      if (error || !data.user) throw error ?? new Error('QA user creation returned no user');
      id = data.user.id;
      await syncGoogleLogin(service, () => ({ ciphertext: '', iv: '' }), {
        user: data.user,
        providerRefreshToken: null,
        providerScope: null,
      });
      const login = await session.auth.signInWithPassword({ email, password: QA_PASSWORD });
      expect(login.error).toBeNull();
      expect(login.data.user?.id).toBe(id);
    });

    afterAll(async () => {
      try {
        if (id) {
          await sql`delete from public.user_identities where user_id = ${id}::uuid`;
          await sql`delete from public.profiles where id = ${id}::uuid`;
          const { error } = await service.auth.admin.deleteUser(id);
          if (error) throw error;
        }
      } finally {
        await sql?.end();
      }
    });

    it('refuses edits to role and display name from a signed-in profile owner', async () => {
      // Establish the database guard before attempting a denied write.
      const [guard] = await sql`
      select tgenabled from pg_trigger
      where tgrelid = 'public.profiles'::regclass
        and tgname = 'profiles_require_server_update'
    `;
      expect(guard, 'profiles update guard').toEqual({ tgenabled: 'A' });

      const before = await readProfile();
      const read = await session.from('profiles').select('id,role').eq('id', id!).single();
      expect(read.error).toBeNull();
      expect(read.data).toEqual({ id, role: 'user' });

      for (const values of [{ role: 'qa-role' }, { display_name: 'QA direct edit' }]) {
        const { error } = await session.from('profiles').update(values).eq('id', id!);
        expect(error?.code).toBe('42501');
        expect(await readProfile()).toEqual(before);
      }
    });

    it('keeps server-side profile editing, onboarding and administrator role changes working', async () => {
      const user = { id, supabaseId: id, email, role: 'user' };
      const username = `qa-${id!.slice(0, 8)}`;
      const edit = await editProfile({
        locals: { user },
        request: new Request('http://localhost/api/me', {
          method: 'PATCH',
          body: JSON.stringify({ displayName: 'QA Edited', username }),
        }),
      } as Parameters<typeof editProfile>[0]);
      expect(edit.status).toBe(200);
      expect(await readProfile()).toMatchObject({ display_name: 'QA Edited', username });

      const form = new FormData();
      form.set('displayName', 'QA Onboarded');
      form.set('language', 'en');
      await expect(
        onboarding.user({
          locals: { user },
          request: new Request('http://localhost/onboarding', { method: 'POST', body: form }),
        } as Parameters<typeof onboarding.user>[0]),
      ).rejects.toMatchObject({ status: 303, location: '/home' });

      const role = await editUser({
        locals: { user: { role: 'admin' }, tenantCtx: { tenantId: ORG_BUSINESS } },
        params: { id },
        request: new Request('http://localhost/api/users', {
          method: 'PATCH',
          body: JSON.stringify({ role: 'admin' }),
        }),
      } as Parameters<typeof editUser>[0]);
      expect(role.status).toBe(200);
      expect(await readProfile()).toMatchObject({
        role: 'admin',
        display_name: 'QA Onboarded',
        username,
        onboarded_at: expect.any(Date),
      });
      await sql`update public.profiles set personal_agent_id = 'qa-profile-agent' where id = ${id!}::uuid`;
      expect(await readProfile()).toMatchObject({ personal_agent_id: 'qa-profile-agent' });
    });

    it('matches the existing notification worker catalog', async () => {
      const catalog = await sql.begin(readNotificationProjectionCatalog);
      expect(notificationProjectionCatalogMatches(catalog)).toBe(true);
    });
  });
}

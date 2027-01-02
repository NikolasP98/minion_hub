import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as subscriptions from '../../../src/routes/api/shared-identities/+server';
import * as subscription from '../../../src/routes/api/shared-identities/[identityId]/+server';
import * as manage from '../../../src/routes/api/shared-identities/manage/+server';
import { testDatabaseUrl } from '../../../src/server/test-utils/test-db-url';
import { validateQaDatabaseUrl } from '../qa-database-guard';
import { personaEmail, QA_PASSWORD } from './ids';
import { ORG_BUSINESS } from './tenancy';

export function registerSharedMailboxServerWrites() {
  const dbUrl = testDatabaseUrl();

  describe.skipIf(!dbUrl)('Server-owned shared mailbox subscriptions', () => {
    const label = `qa_shared_${crypto.randomUUID().replaceAll('-', '')}`;
    let sql: ReturnType<typeof postgres>;
    let session: SupabaseClient;
    let memberId: string;
    let ownerId: string;
    let ownerAccountType: string;
    let identityId: string;

    async function state() {
      const [row] = await sql`
        select i.shareable as shared, exists(
          select 1 from public.identity_subscriptions s where s.identity_id = i.id
        ) as subscribed
        from public.user_identities i where i.id = ${identityId}::uuid
      `;
      return row;
    }

    async function reset(shareable: boolean, subscribed: boolean) {
      await sql`delete from public.identity_subscriptions where identity_id = ${identityId}::uuid`;
      await sql`update public.user_identities set shareable = ${shareable} where id = ${identityId}::uuid`;
      if (subscribed) {
        await sql`
          insert into public.identity_subscriptions (identity_id, subscriber_profile_id, organization_id)
          values (${identityId}::uuid, ${memberId}::uuid, ${ORG_BUSINESS}::uuid)
        `;
      }
    }

    function memberEvent(method: string, body?: unknown) {
      return {
        locals: {
          user: { id: memberId, supabaseId: memberId, role: 'user' },
          orgId: ORG_BUSINESS,
          tenantCtx: { tenantId: ORG_BUSINESS },
        },
        params: { identityId },
        request: new Request('http://localhost/api/shared-identities', {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      } as unknown as Parameters<typeof subscriptions.POST>[0];
    }

    /** Status of the administrator's share / un-share call, whether it answers or throws. */
    function setShared(shareable: boolean): Promise<number> {
      const event = {
        locals: { user: { id: ownerId, supabaseId: ownerId, role: 'admin' } },
        request: new Request('http://localhost/api/shared-identities/manage', {
          method: 'POST',
          body: JSON.stringify({ kind: 'shareable', identityId, shareable }),
        }),
      } as unknown as Parameters<typeof manage.POST>[0];
      return Promise.resolve(manage.POST(event)).then(
        (response) => response.status,
        (failure: { status?: number }) => failure.status ?? 500,
      );
    }

    beforeAll(async () => {
      sql = postgres(validateQaDatabaseUrl(dbUrl, { allowPort: true }).href, { prepare: false });
      const [database] = await sql`
        select shobj_description(oid, 'pg_database') as marker
        from pg_database where datname = current_database()
      `;
      expect(database?.marker).toBe('minion-hub-qa:v1');

      session = createClient(
        process.env.PUBLIC_SUPABASE_URL!,
        process.env.PUBLIC_SUPABASE_ANON_KEY!,
        { auth: { persistSession: false, autoRefreshToken: false } },
      );
      const login = await session.auth.signInWithPassword({
        email: personaEmail('tenancy.user.staff'),
        password: QA_PASSWORD,
      });
      expect(login.error).toBeNull();
      memberId = login.data.user!.id;

      const [owner] = await sql`
        select p.id, p.account_type from public.profiles p
        join public.organization_members m on m.profile_id = p.id
        where p.email = ${personaEmail('tenancy.user.owner')}
          and m.organization_id = ${ORG_BUSINESS}::uuid
      `;
      expect(owner).toBeDefined();
      ownerId = owner.id;
      ownerAccountType = owner.account_type;
      const members = await sql`
        select 1 from public.organization_members
        where organization_id = ${ORG_BUSINESS}::uuid and profile_id = ${memberId}::uuid
      `;
      expect(members).toHaveLength(1);

      // Only a service account's mailbox can be shared through the Hub.
      await sql`update public.profiles set account_type = 'service' where id = ${ownerId}::uuid`;
      const [identity] = await sql`
        insert into public.user_identities (user_id, provider, kind, external_id, shareable)
        values (${ownerId}::uuid, 'qa-shared-mailbox', 'oauth', ${label}, true)
        returning id
      `;
      identityId = identity.id;
    });

    afterAll(async () => {
      try {
        await sql.unsafe(
          `drop trigger if exists "${label}" on public.identity_subscriptions;
           drop function if exists public."${label}"()`,
        );
        if (identityId)
          await sql`delete from public.user_identities where id = ${identityId}::uuid`;
        if (ownerId)
          await sql`update public.profiles set account_type = ${ownerAccountType} where id = ${ownerId}::uuid`;
      } finally {
        await sql?.end();
      }
    });

    it('refuses a direct subscription write from a signed-in member', async () => {
      await reset(false, false);
      const { error } = await session.from('identity_subscriptions').insert({
        identity_id: identityId,
        subscriber_profile_id: memberId,
        organization_id: ORG_BUSINESS,
      });
      expect(error?.code).toBe('42501');
      expect(await state()).toEqual({ shared: false, subscribed: false });

      const rights = await sql`
        select role, privilege
        from unnest(array['anon', 'authenticated']) as roles(role)
        cross join unnest(array['INSERT', 'UPDATE']) as privileges(privilege)
        where has_table_privilege(role, 'public.identity_subscriptions', privilege)
      `;
      expect(rights, 'client write privileges').toEqual([]);
    });

    it('un-share fails as a whole when ending the subscriptions fails', async () => {
      await reset(true, true);
      await sql.unsafe(
        `create function public."${label}"() returns trigger language plpgsql as
           $$ begin raise exception 'qa: subscription cleanup refused'; end $$;
         create trigger "${label}" before delete on public.identity_subscriptions
           for each row when (old.identity_id = '${identityId}')
           execute function public."${label}"()`,
      );
      let status: number;
      try {
        status = await setShared(false);
        // Never unshared with a subscriber left behind.
        expect(await state()).toEqual({ shared: true, subscribed: true });
      } finally {
        await sql.unsafe(`drop trigger "${label}" on public.identity_subscriptions`);
      }
      expect(status).toBe(400);

      expect(await setShared(false)).toBe(200);
      expect(await state()).toEqual({ shared: false, subscribed: false });
    });

    it('keeps subscribe, unsubscribe and un-share working through the Hub', async () => {
      await reset(true, false);
      const subscribed = await subscriptions.POST(memberEvent('POST', { identityId }));
      expect(subscribed.status).toBe(200);
      const own = await session
        .from('identity_subscriptions')
        .select('identity_id')
        .eq('identity_id', identityId);
      expect(own.error).toBeNull();
      expect(own.data).toEqual([{ identity_id: identityId }]);

      const unsubscribed = await subscription.DELETE(
        memberEvent('DELETE') as unknown as Parameters<typeof subscription.DELETE>[0],
      );
      expect(unsubscribed.status).toBe(200);
      expect(await state()).toEqual({ shared: true, subscribed: false });

      await subscriptions.POST(memberEvent('POST', { identityId }));
      expect(await setShared(false)).toBe(200);
      expect(await state()).toEqual({ shared: false, subscribed: false });

      // An opt-in left over from before never returns when the mailbox is shared again.
      await reset(false, true);
      expect(await setShared(true)).toBe(200);
      expect(await state()).toEqual({ shared: true, subscribed: false });
    });
  });
}

/**
 * Spec 208: WhatsApp notices leave the Inbox while the viewer's organisation has WhatsApp off.
 * Real rows end to end: the claim route writes, the real lease resolver and switch readers
 * decide, the real feed and count read. Only the role lookup (PostgREST) is stood in for.
 */
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { isLoopbackHostname } from '../../../../scripts/qa/backend';

const h = vi.hoisted(() => ({ db: undefined as unknown, detached: [] as Promise<unknown>[] }));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => h.db,
  getOrgTransactionDb: () => h.db,
}));
vi.mock('$server/services/rbac.service', () => ({
  listOrgCapabilityKeys: async () => ['channels:manage', 'scheduling:manage', 'stock:manage'],
}));
vi.mock('@vercel/functions', () => ({
  waitUntil: (work: Promise<unknown>) => h.detached.push(work),
}));

import type { CoreCtx } from '$server/auth/core-ctx';
import { runWithBuildChannel } from '$server/gateway-channel';
import type { GatewayChannel } from '../gateway.pg.service';
import { POST as claim } from '../../../routes/api/gateway/whatsapp/claim/+server';
import { dismiss, listFeed, readAll, unreadCount, upsertNotification } from './inbox.service';

const url = testDatabaseUrl();

describe.skipIf(!url)('Inbox with WhatsApp off against local QA PostgreSQL', () => {
  if (!url) return;
  if (!isLoopbackHostname(new URL(url).hostname))
    throw new Error('Inbox plugin proof requires local QA');
  const pg = postgres(url, { max: 4, prepare: false });
  h.db = drizzle(pg);

  const holderOrg = randomUUID();
  const askingOrg = randomUUID();
  const [unusedGw, holderGw, askingGw] = [randomUUID(), randomUUID(), randomUUID()];
  const number = `5190${String(Date.now()).slice(-8)}`;
  const holder = { db: h.db, tenantId: holderOrg, profileId: randomUUID() } as CoreCtx;
  const asking = { db: h.db, tenantId: askingOrg, profileId: randomUUID() } as CoreCtx;

  const seen = (ctx: CoreCtx, channel: GatewayChannel) =>
    runWithBuildChannel(channel, async () => ({
      kinds: (await listFeed(ctx)).items.map((item) => item.kind).sort(),
      unread: await unreadCount(ctx),
    }));
  const both = async () => ({
    holder: await seen(holder, 'prd'),
    asking: await seen(asking, 'dev'),
  });
  const setOff = (org: string, gateway: string, disabled = true) =>
    pg`insert into plugin_org_disabled (org_id, gateway_id, plugin_id, disabled)
       values (${org}, ${gateway}, 'whatsapp', ${disabled})
       on conflict (org_id, gateway_id, plugin_id) do update set disabled = excluded.disabled`;
  const refused = { kinds: ['channel.whatsapp_claim_refused', 'stock.low'], unread: 2 };
  const quiet = { kinds: ['stock.low'], unread: 1 };

  beforeAll(async () => {
    await pg`insert into organizations (id, name, kind) values
      (${holderOrg}, 'Inbox proof holder', 'business'), (${askingOrg}, 'Inbox proof asking', 'business')`;
    // The unused gateway is older, so only the lease makes the other one the target.
    await pg`insert into gateway (id, org_id, name, url, token_ciphertext, channel, created_at) values
      (${unusedGw}, ${holderOrg}, 'unused', 'ws://127.0.0.1:19981', 'fixture', 'prd', now() - interval '1 day'),
      (${holderGw}, ${holderOrg}, 'holder', 'ws://127.0.0.1:19982', 'fixture', 'prd', now()),
      (${askingGw}, ${askingOrg}, 'asking', 'ws://127.0.0.1:19983', 'fixture', 'dev', now())`;
    await pg`insert into gateway_lease (org_id, channel, gateway_id, expires_at) values
      (${holderOrg}, 'prd', ${holderGw}, now() + interval '1 hour'),
      (${askingOrg}, 'dev', ${askingGw}, now() + interval '1 hour')`;
    await pg`insert into whatsapp_number_claims (number, gateway_id, account_id)
      values (${number}, ${holderGw}, 'fixture-primary')`;
    // The seed's global notices are not part of this proof.
    for (const ctx of [holder, asking])
      for (const { id } of (await listFeed(ctx, { limit: 100 })).items) await dismiss(ctx, id);
  });

  beforeEach(async () => {
    h.detached.length = 0;
    await pg`delete from plugin_org_disabled where org_id in ${pg([holderOrg, askingOrg])}`;
    await pg`delete from app_notifications where org_id in ${pg([holderOrg, askingOrg])}`;
    for (const ctx of [holder, asking])
      await upsertNotification(ctx, {
        scope: 'role',
        orgId: ctx.tenantId,
        capability: 'stock:manage',
        kind: 'stock.low',
        title: 'control',
      });
  });

  afterAll(async () => {
    await pg`delete from app_notification_reads where profile_id in ${pg([holder.profileId!, asking.profileId!])}`;
    await pg`delete from app_notifications where org_id in ${pg([holderOrg, askingOrg])}`;
    await pg`delete from gateway where id in ${pg([unusedGw, holderGw, askingGw])}`;
    await pg`delete from organizations where id in ${pg([holderOrg, askingOrg])}`;
    await pg.end();
  });

  async function refuseDevCopy() {
    const response = (await claim({
      locals: { serverId: askingGw, tenantCtx: { tenantId: askingOrg } },
      request: new Request('http://localhost/api/gateway/whatsapp/claim', {
        method: 'POST',
        body: JSON.stringify({
          action: 'claim-dev-copy',
          number,
          accountId: `dev-copy-${randomUUID()}`,
        }),
      }),
    } as never)) as Response;
    expect(await response.json()).toEqual({ claimed: false });
    await Promise.all(h.detached);
    expect(await pg`select 1 from whatsapp_dev_copy_claims where number = ${number}`).toEqual([]);
  }

  it('a notice written while On leaves the feed and the count when Off and returns when On', async () => {
    await refuseDevCopy();
    expect(await both()).toEqual({ holder: refused, asking: refused });
    await setOff(holderOrg, holderGw);
    expect(await both()).toEqual({ holder: quiet, asking: refused });
    await setOff(holderOrg, holderGw, false);
    expect(await both()).toEqual({ holder: refused, asking: refused });
  });

  it("a refusal while one side is Off is recorded for both and hides only that side's notice", async () => {
    await setOff(askingOrg, askingGw);
    await refuseDevCopy();
    expect(await both()).toEqual({ holder: refused, asking: quiet });
    await setOff(askingOrg, askingGw, false);
    expect(await both()).toEqual({ holder: refused, asking: refused });
  });

  it('an Off row on a gateway the lease does not name changes nothing', async () => {
    await setOff(holderOrg, unusedGw);
    await refuseDevCopy();
    expect(await both()).toEqual({ holder: refused, asking: refused });
  });

  it('a view with no leased gateway hides the notice', async () => {
    await refuseDevCopy();
    expect(await seen(holder, 'dev')).toEqual(quiet);
  });

  it('hides every WhatsApp kind, and reading everything while Off leaves them unread', async () => {
    const kinds = [
      'channel.whatsapp_claim_refused',
      'channel.whatsapp_dev_copy_linked',
      'channel.whatsapp_logged_out',
      'reminders.account_unlinked',
    ];
    for (const kind of kinds)
      await upsertNotification(holder, {
        scope: 'org',
        orgId: holderOrg,
        kind,
        title: 'WhatsApp fixture',
      });
    await setOff(holderOrg, holderGw);
    expect(await seen(holder, 'prd')).toEqual(quiet);
    await runWithBuildChannel('prd', () => readAll(holder));
    await setOff(holderOrg, holderGw, false);
    expect(await seen(holder, 'prd')).toEqual({ kinds: [...kinds, 'stock.low'], unread: 4 });
  });
});

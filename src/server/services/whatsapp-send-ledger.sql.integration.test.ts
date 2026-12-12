import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';

/**
 * Spec 168 S1, FR-06 and the data model's "claim row": a page send's row is written as
 * `app_ledger` before dispatch and stays invisible to chat-keyed readers until finalized.
 */
let requestDb: postgres.Sql;
const { enqueueConversationBrainChanges } = vi.hoisted(() => ({
  enqueueConversationBrainChanges: vi.fn(async () => null),
}));

vi.mock('$server/db/pg-pool', async (load) => ({
  ...(await load<typeof import('$server/db/pg-pool')>()),
  getPgClient: () => requestDb,
  getRlsPgClient: () => requestDb,
}));
vi.mock('./brain-corpus-jobs.service', () => ({ enqueueConversationBrainChanges }));

import { claimPageSend, finalizePageSend, STALE_PENDING_MS } from './whatsapp-send-ledger';
import { listRecentConversations, listThreadMessages } from './messages.service';

const org = randomUUID();
const gw = randomUUID();
const account = '51900000663';
const customer = '+51911111111';

let fixture: OperatorNativeChild;
let contactId: string;

const claimFor = (over: Partial<Parameters<typeof claimPageSend>[0]> = {}) => ({
  orgId: org,
  gatewayId: gw,
  clientId: randomUUID(),
  accountId: account,
  chatId: customer,
  text: 'Hola, le escribimos de la clínica',
  profileId: randomUUID(),
  ...over,
});

async function stored(clientId: string) {
  const [row] = await fixture.owner<
    {
      chat_id: string | null;
      sender_id: string | null;
      is_bot: boolean | null;
      success: boolean | null;
      error: string | null;
      occurred_at: Date;
      metadata: Record<string, unknown>;
    }[]
  >`select chat_id, sender_id, is_bot, success, error, occurred_at, metadata
    from messages where org_id = ${org} and client_id = ${clientId}`;
  return row;
}

/**
 * The outbound window shared by the reminder reader (`reminders.service.ts:616-623`) and the
 * reconfirm reader (`reconfirm.service.ts:464-468`), without their narrowing not-exists
 * clauses: a row this broader predicate skips, both readers skip.
 */
async function staffWroteTo(peer: string, since: Date) {
  const p9 = peer.replace(/\D/g, '').slice(-9);
  const rows = await fixture.owner`
    select 1 from messages o
    where o.org_id = ${org} and o.direction = 'outbound' and o.channel = 'whatsapp'
      and coalesce(o.is_group, false) = false
      and (right(regexp_replace(coalesce(o.chat_id,''),'\\D','','g'), 9) = ${p9}
        or right(regexp_replace(coalesce(o.sender_id,''),'\\D','','g'), 9) = ${p9})
      and o.occurred_at > ${since}
      and o.account_id = ${account}`;
  return rows.length > 0;
}

describe('WhatsApp page send ledger against PostgreSQL', () => {
  beforeAll(async () => {
    fixture = await openOperatorNativeChild('wa');
    contactId = randomUUID();
    await fixture.owner`insert into crm_contacts (id, org_id, source) values (${contactId}, ${org}, 'test')`;
    await fixture.owner`insert into crm_contact_identities (org_id, contact_id, channel, external_id)
      values (${org}, ${contactId}, 'whatsapp', ${customer})`;
    requestDb = postgres(fixture.url.href, { max: 4, prepare: false, onnotice: () => undefined });
  }, 120_000);

  afterAll(async () => {
    await requestDb?.end({ timeout: 3 });
    await fixture?.close();
  });

  beforeEach(() => enqueueConversationBrainChanges.mockClear());

  it('a claim is invisible to the dock, the CRM timeline and the staff-wrote windows', async () => {
    const since = new Date(Date.now() - 1000);
    const claim = claimFor();
    expect(await claimPageSend(claim)).toEqual({ kind: 'dispatch' });
    expect(await stored(claim.clientId)).toMatchObject({
      chat_id: null,
      sender_id: account,
      is_bot: false,
      success: null,
      error: null,
      metadata: {
        sendState: 'pending',
        chatId: customer,
        sentBy: claim.profileId,
        source: 'whatsapp-page',
      },
    });
    const dock = await listRecentConversations(org, 100, 0, { fresh: true });
    expect(dock.some((c) => (c as { content?: string }).content === claim.text)).toBe(false);
    expect(await listThreadMessages(org, 'whatsapp', customer, 60, { fresh: true })).toEqual([]);
    const timeline = await fixture.owner`
      select 1 from crm_contact_timeline where client_id = ${claim.clientId}`;
    expect(timeline).toHaveLength(0);
    expect(await staffWroteTo(customer, since)).toBe(false);
  });

  it('finalize sent shows the row, rebuilds the contact stats and feeds the brain corpus', async () => {
    const since = new Date(Date.now() - 1000);
    const claim = claimFor({ text: 'sent text' });
    await claimPageSend(claim);
    await finalizePageSend(claim, { outcome: 'accepted', messageId: 'wamid.1' });
    expect(await stored(claim.clientId)).toMatchObject({
      chat_id: customer,
      success: true,
      error: null,
      metadata: { sendState: 'sent' },
    });
    const thread = await listThreadMessages(org, 'whatsapp', customer, 60, { fresh: true });
    expect(thread.map((m) => (m as { clientId: string }).clientId)).toContain(claim.clientId);
    const timeline = await fixture.owner`
      select 1 from crm_contact_timeline where client_id = ${claim.clientId}`;
    expect(timeline).toHaveLength(1);
    const [stats] = await fixture.owner<{ outbound_count: string }[]>`
      select outbound_count from crm_contact_activity_stats where contact_id = ${contactId}`;
    expect(Number(stats.outbound_count)).toBeGreaterThanOrEqual(1);
    expect(await staffWroteTo(customer, since)).toBe(true);
    expect(enqueueConversationBrainChanges).toHaveBeenCalledTimes(1);
    expect(enqueueConversationBrainChanges).toHaveBeenCalledWith(org, [
      expect.objectContaining({ channel: 'whatsapp', accountId: account, chatId: customer }),
    ]);
  });

  it('finalize unknown shows the row as not confirmed; refused stays invisible', async () => {
    const unknown = claimFor({ text: 'unknown text' });
    await claimPageSend(unknown);
    await finalizePageSend(unknown, { outcome: 'unknown' });
    expect(await stored(unknown.clientId)).toMatchObject({
      chat_id: customer,
      success: null,
      error: 'send_unconfirmed',
      metadata: { sendState: 'unknown' },
    });
    const refused = claimFor({ text: 'refused text' });
    await claimPageSend(refused);
    await finalizePageSend(refused, { outcome: 'refused', reason: 'no_listener' });
    expect(await stored(refused.clientId)).toMatchObject({
      chat_id: null,
      success: false,
      error: 'refused:no_listener',
      metadata: { sendState: 'refused' },
    });
    const thread = await listThreadMessages(org, 'whatsapp', customer, 60, { fresh: true });
    const ids = thread.map((m) => (m as { clientId: string }).clientId);
    expect(ids).toContain(unknown.clientId);
    expect(ids).not.toContain(refused.clientId);
    expect(enqueueConversationBrainChanges).not.toHaveBeenCalled();
  });

  it('a refused finalize never overwrites a row that is no longer pending', async () => {
    const claim = claimFor({ text: 'guarded' });
    await claimPageSend(claim);
    await finalizePageSend(claim, { outcome: 'unknown' });
    await finalizePageSend(claim, { outcome: 'refused', reason: 'connect' });
    expect(await stored(claim.clientId)).toMatchObject({
      chat_id: customer,
      metadata: { sendState: 'unknown' },
    });
  });

  it('repeats answer from the stored row (contract 2 repeat table)', async () => {
    const sent = claimFor({ text: 'repeat sent' });
    await claimPageSend(sent);
    await finalizePageSend(sent, { outcome: 'accepted', messageId: null });
    expect(await claimPageSend(sent)).toEqual({ kind: 'repeat', outcome: 'accepted' });

    const unknown = claimFor({ text: 'repeat unknown' });
    await claimPageSend(unknown);
    await finalizePageSend(unknown, { outcome: 'unknown' });
    expect(await claimPageSend(unknown)).toEqual({ kind: 'repeat', outcome: 'unknown' });

    const young = claimFor({ text: 'repeat young pending' });
    await claimPageSend(young);
    expect(await claimPageSend(young)).toEqual({ kind: 'repeat', outcome: 'unknown' });
    expect((await stored(young.clientId)).metadata.sendState).toBe('pending');
  });

  it('a repeat that finds pending 60 s or older finalizes it as unknown', async () => {
    const stale = claimFor({ text: 'repeat stale pending' });
    await claimPageSend(stale, Date.now() - STALE_PENDING_MS - 1000);
    expect(await claimPageSend(stale)).toEqual({ kind: 'repeat', outcome: 'unknown' });
    expect(await stored(stale.clientId)).toMatchObject({
      chat_id: customer,
      error: 'send_unconfirmed',
      metadata: { sendState: 'unknown' },
    });
  });

  it('a repeat with another account, chat or text, or over a foreign row, is a conflict (409)', async () => {
    const claim = claimFor({ text: 'mismatch' });
    await claimPageSend(claim);
    expect(await claimPageSend({ ...claim, accountId: '51900000111' })).toEqual({
      kind: 'conflict',
    });
    expect(await claimPageSend({ ...claim, chatId: '+51922222222' })).toEqual({
      kind: 'conflict',
    });
    expect(await claimPageSend({ ...claim, text: 'other text' })).toEqual({ kind: 'conflict' });
    const foreign = randomUUID();
    await fixture.owner`insert into messages (client_id, org_id, gateway_id, direction, channel,
        account_id, chat_id, content, occurred_at)
      values (${foreign}, ${org}, ${gw}, 'outbound', 'whatsapp', ${account}, ${customer},
        'dock text', now())`;
    expect(await claimPageSend(claimFor({ clientId: foreign, text: 'dock text' }))).toEqual({
      kind: 'conflict',
    });
  });

  it('a repeat or refused re-claim from another gateway is a conflict and dispatches nothing', async () => {
    const otherGateway = randomUUID();
    const sent = claimFor({ text: 'sent on one gateway' });
    await claimPageSend(sent);
    await finalizePageSend(sent, { outcome: 'accepted', messageId: null });
    expect(await claimPageSend({ ...sent, gatewayId: otherGateway })).toEqual({
      kind: 'conflict',
    });
    const refused = claimFor({ text: 'refused on one gateway' });
    await claimPageSend(refused, Date.now() - 120_000);
    await finalizePageSend(refused, { outcome: 'refused', reason: 'no_listener' });
    expect(await claimPageSend({ ...refused, gatewayId: otherGateway })).toEqual({
      kind: 'conflict',
    });
    expect(await stored(refused.clientId)).toMatchObject({
      chat_id: null,
      metadata: { sendState: 'refused' },
    });
  });

  it('a refused row is re-claimed once, at its own time; a lost race answers unknown', async () => {
    const claim = claimFor({ text: 'retry me' });
    await claimPageSend(claim, Date.now() - 120_000);
    await finalizePageSend(claim, { outcome: 'refused', reason: 'no_listener' });
    const before = (await stored(claim.clientId)).occurred_at;
    const results = await Promise.all([claimPageSend(claim), claimPageSend(claim)]);
    expect(results).toContainEqual({ kind: 'dispatch' });
    expect(results).toContainEqual({ kind: 'repeat', outcome: 'unknown' });
    const row = await stored(claim.clientId);
    expect(row).toMatchObject({
      chat_id: null,
      success: null,
      error: null,
      metadata: { sendState: 'pending' },
    });
    expect(row.occurred_at.getTime()).toBeGreaterThan(before.getTime() + 60_000);
  });
});

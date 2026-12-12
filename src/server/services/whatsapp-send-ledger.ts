import { sql } from 'drizzle-orm';
import { withOrg } from '$server/db/pg-ledger-client';
import { enqueueConversationBrainChanges } from './brain-corpus-jobs.service';
import { bustMessageCaches } from './messages.service';
import type { SendClassification } from './whatsapp-send-classify';

/**
 * Spec 168 data model, "The claim row": a page send writes its `messages` row BEFORE
 * dispatch, with `chat_id = null` so chat-keyed readers skip it, then finalizes it from
 * the gateway's answer. `app_ledger` cannot delete, so visibility rides on `chat_id`.
 */
export interface PageSendClaim {
  orgId: string;
  gatewayId: string;
  clientId: string;
  accountId: string;
  /** `+digits` for a New chat, or the thread's own chat ID. */
  chatId: string;
  text: string;
  profileId: string | null;
}

/** What the caller does next: dispatch, or answer a repeat without dispatching. */
export type ClaimOutcome =
  { kind: 'dispatch' } | { kind: 'repeat'; outcome: 'accepted' | 'unknown' } | { kind: 'conflict' };

/** A repeat that finds `pending` this old finalizes it as `unknown` (contract 2, Repeats). */
export const STALE_PENDING_MS = 60_000;

interface StoredRow {
  gateway_id: string | null;
  account_id: string | null;
  content: string | null;
  send_state: string | null;
  chat_id_meta: string | null;
  claimed_at: string | null;
}

export async function claimPageSend(claim: PageSendClaim, now = Date.now()): Promise<ClaimOutcome> {
  return withOrg(claim.orgId, async (tx) => {
    const metadata = {
      sendState: 'pending',
      chatId: claim.chatId,
      claimedAt: new Date(now).toISOString(),
      sentBy: claim.profileId,
      source: 'whatsapp-page',
    };
    // TODO(handoff): the pending claim row (chat_id null) and finalized page rows are visible to readers
    // that ignore chat_id (spec 168 "Unscoped readers", Not covered). Pointer: minion-meta
    // proposals/2026-12-10-whatsapp-page-s1-open-ends.md.
    const inserted = (await tx.execute(sql`
      insert into messages (client_id, org_id, gateway_id, direction, channel, account_id,
        chat_id, is_group, sender_id, sender_name, is_bot, content, message_id, success, error,
        occurred_at, metadata)
      values (${claim.clientId}, ${claim.orgId}, ${claim.gatewayId}, 'outbound', 'whatsapp',
        ${claim.accountId}, null, false, ${claim.accountId}, null, false, ${claim.text}, null,
        null, null, ${new Date(now).toISOString()}::timestamptz, ${JSON.stringify(metadata)}::jsonb)
      on conflict (org_id, client_id) do nothing
      returning id
    `)) as unknown as Array<{ id: string }>;
    if (inserted.length > 0) return { kind: 'dispatch' };

    const [stored] = (await tx.execute(sql`
      select gateway_id, account_id, content, metadata->>'sendState' as send_state,
        metadata->>'chatId' as chat_id_meta, metadata->>'claimedAt' as claimed_at
      from messages where org_id = ${claim.orgId} and client_id = ${claim.clientId}
    `)) as unknown as StoredRow[];
    // A send intent belongs to the gateway it was claimed on: the same client ID from
    // another gateway (another build channel's tab) is a new intent, never a repeat.
    if (
      !stored?.send_state ||
      stored.gateway_id !== claim.gatewayId ||
      stored.account_id !== claim.accountId ||
      stored.chat_id_meta !== claim.chatId ||
      stored.content !== claim.text
    )
      return { kind: 'conflict' };
    if (stored.send_state === 'sent') return { kind: 'repeat', outcome: 'accepted' };
    if (stored.send_state === 'unknown') return { kind: 'repeat', outcome: 'unknown' };
    if (stored.send_state === 'pending') {
      const claimedAt = stored.claimed_at ? Date.parse(stored.claimed_at) : Number.NaN;
      if (!(now - claimedAt < STALE_PENDING_MS)) {
        await tx.execute(sql`
          update messages
          set chat_id = metadata->>'chatId', error = 'send_unconfirmed',
              metadata = metadata || jsonb_build_object('sendState', 'unknown')
          where org_id = ${claim.orgId} and client_id = ${claim.clientId}
            and metadata->>'sendState' = 'pending'
        `);
      }
      return { kind: 'repeat', outcome: 'unknown' };
    }
    if (stored.send_state === 'refused') {
      const reclaimed = (await tx.execute(sql`
        update messages
        set metadata = metadata || jsonb_build_object('sendState', 'pending',
              'claimedAt', ${new Date(now).toISOString()}::text),
            success = null, error = null, occurred_at = ${new Date(now).toISOString()}::timestamptz
        where org_id = ${claim.orgId} and client_id = ${claim.clientId}
          and gateway_id = ${claim.gatewayId} and account_id = ${claim.accountId}
          and metadata->>'sendState' = 'refused'
        returning id
      `)) as unknown as Array<{ id: string }>;
      // No row back: another request re-claimed it first.
      return reclaimed.length > 0 ? { kind: 'dispatch' } : { kind: 'repeat', outcome: 'unknown' };
    }
    return { kind: 'conflict' };
  });
}

/**
 * Finalize a claimed row from the classification. `sent` and `unknown` set `chat_id`
 * (the row becomes visible); `refused` keeps it null. Only `sent` feeds the brain corpus.
 */
export async function finalizePageSend(
  claim: Pick<PageSendClaim, 'orgId' | 'clientId' | 'accountId' | 'chatId' | 'text'>,
  result: SendClassification,
): Promise<void> {
  const { orgId, clientId } = claim;
  await withOrg(orgId, async (tx) => {
    if (result.outcome === 'accepted') {
      await tx.execute(sql`
        update messages
        set chat_id = metadata->>'chatId', success = true, error = null,
            metadata = metadata || jsonb_build_object('sendState', 'sent')
        where org_id = ${orgId} and client_id = ${clientId}
      `);
    } else if (result.outcome === 'unknown') {
      await tx.execute(sql`
        update messages
        set chat_id = metadata->>'chatId', success = null, error = 'send_unconfirmed',
            metadata = metadata || jsonb_build_object('sendState', 'unknown')
        where org_id = ${orgId} and client_id = ${clientId}
      `);
    } else {
      await tx.execute(sql`
        update messages
        set success = false, error = ${`refused:${result.reason}`},
            metadata = metadata || jsonb_build_object('sendState', 'refused')
        where org_id = ${orgId} and client_id = ${clientId}
          and metadata->>'sendState' = 'pending'
      `);
    }
  });
  await bustMessageCaches(orgId);
  if (result.outcome !== 'accepted') return;
  try {
    await enqueueConversationBrainChanges(orgId, [
      {
        channel: 'whatsapp',
        accountId: claim.accountId,
        chatId: claim.chatId,
        isGroup: false,
        isBot: false,
        content: claim.text,
        occurredAt: Date.now(),
      },
    ]);
  } catch (cause) {
    // The ledger row is final; reconcile repairs a missed enqueue, as after ingest.
    console.error('[brain-corpus] page-send enqueue failed; reconcile will repair', cause);
  }
}

import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireServerToken } from '$server/auth/authorize';
import { waitUntil } from '@vercel/functions';
import {
  insertMessagesDetailed,
  applyRoutingPatches,
  type IngestRow,
  type RoutingPatch,
} from '$server/services/messages.service';
import { getCoreCtx } from '$server/auth/core-ctx';
import { handleInboundForReminders } from '$server/services/reminder-reply-trigger.service';
import { advanceBrainCorpusJobNow } from '$server/services/brain-corpus-jobs.service';
import { isDevCopyClientId, isDevCopySlot } from '$server/services/whatsapp-dev-copy.service';
import { custodyLedgerFence } from '$server/services/custody-ledger-fence';
import { readInstagramPolicy } from '$server/services/meta/instagram-policy.service';

export const POST: RequestHandler = async ({ locals, request }) => {
  // Gateway token only: a browser session has tenantCtx but no serverId.
  const { tenantCtx, serverId } = requireServerToken(locals);
  const orgId = tenantCtx.tenantId;
  const scope = await getCoreCtx(locals);
  const gatewayInstagramExcluded =
    !scope || (await readInstagramPolicy(scope, null)).mode !== 'legacy';

  const body = (await request.json()) as { rows?: IngestRow[]; patches?: RoutingPatch[] };
  const submittedRows = (Array.isArray(body.rows) ? body.rows : []).filter(
    (r): r is IngestRow => typeof r?.clientId === 'string' && r.clientId.length > 0,
  );
  const submittedPatches = Array.isArray(body.patches) ? body.patches : [];
  // Dev copies have their own forever-reserved slot namespace. A late outbox
  // retry after unlink is still a copy and must never re-enter the org ledger.
  const isDevRow = (r: IngestRow) =>
    r.channel === 'whatsapp' && (isDevCopySlot(r.accountId) || isDevCopyClientId(r.clientId));
  const droppedRows = submittedRows.filter(isDevRow);
  const denied = (r: IngestRow) =>
    gatewayInstagramExcluded &&
    typeof r.channel === 'string' &&
    r.channel.trim().toLowerCase() === 'instagram';
  const rejectedClientIds = submittedRows.filter(denied).map((row) => row.clientId);
  const rows = submittedRows.filter((r) => !isDevRow(r) && !denied(r));
  const droppedPatches = submittedPatches.filter((p) => isDevCopyClientId(p?.clientId));
  const patches = submittedPatches.filter((p) => !isDevCopyClientId(p?.clientId));

  // Spec 204 step 3.5: a stale custody generation is refused inside the write transaction,
  // so it is never stored or patched and triggers nothing downstream.
  const fence = custodyLedgerFence(orgId, serverId, rows, patches);
  const ingest = await insertMessagesDetailed(orgId, serverId, rows, fence.admitRows);
  if (gatewayInstagramExcluded) {
    await applyRoutingPatches(orgId, patches, fence.admitPatches, serverId);
  } else {
    await applyRoutingPatches(orgId, patches, fence.admitPatches);
  }
  const refusedClientIds = fence.refusedRowIds();
  const refusedPatches = new Set(fence.refusedPatchIds());

  // adapter-vercel's `platform.context` is Edge-only. This app deploys Node 22
  // functions, so use Vercel's official Node request-context API. Outside
  // Vercel the durable bg job remains queued for /api/jobs/tick.
  if (ingest.brainJobId && process.env.VERCEL === '1') {
    waitUntil(
      advanceBrainCorpusJobNow(ingest.brainJobId).catch((cause) => {
        console.error('[brain-corpus] immediate background advance failed', cause);
      }),
    );
  }

  // Spec 139: a client's reply to a reminder is handled as it arrives; the reminders tick is the
  // durable fallback. Must never slow or fail the ingest response.
  if (process.env.VERCEL === '1') {
    try {
      const accepted = new Set(ingest.acceptedClientIds);
      const senders = rows
        .filter(
          (r) =>
            accepted.has(r.clientId) &&
            r.direction === 'inbound' &&
            r.channel === 'whatsapp' &&
            !r.isGroup &&
            typeof r.senderId === 'string' &&
            r.senderId,
        )
        .map((r) => r.senderId as string);
      if (senders.length) {
        waitUntil(
          (async () => {
            const ctx = await getCoreCtx(locals);
            if (ctx) await handleInboundForReminders(ctx, senders);
          })().catch((e) => {
            console.error(
              '[reminders] reply trigger failed',
              e instanceof Error ? e.name : 'unknown',
            );
          }),
        );
      }
    } catch (e) {
      console.error(
        '[reminders] reply trigger setup failed',
        e instanceof Error ? e.name : 'unknown',
      );
    }
  }

  return json({
    ok: true,
    accepted: ingest.accepted + droppedRows.length,
    acceptedClientIds: [...ingest.acceptedClientIds, ...droppedRows.map((row) => row.clientId)],
    ...(rejectedClientIds.length ? { rejectedClientIds } : {}),
    ...(refusedClientIds.length > 0 && { refusedClientIds }),
    patched: submittedPatches.length - refusedPatches.size,
    patchedClientIds: [...patches, ...droppedPatches]
      .map((patch) => patch.clientId)
      .filter((id) => !refusedPatches.has(id)),
    ...(refusedPatches.size > 0 && { refusedPatchClientIds: [...refusedPatches] }),
  });
};

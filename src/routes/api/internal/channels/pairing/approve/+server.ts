import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { resolveGatewayId } from '$server/services/gateway.pg.service';
import { approvePairingRequest } from '$server/services/channel-pairing.service';
import { resolveWorkloadIdentity } from '$server/services/logical-binding.service';
import {
  approveScopedPairing,
  scopedPairingSelector,
  withPairingRefusals,
} from '$server/services/scoped-pairing.service';

/**
 * Approve a pairing request: the gateway has already verified the plaintext code against
 * the stored hash (token-hash.ts) and resolved the sender, so this just adds the sender to
 * channels.allow_from and deletes the pending request. Gateway-Bearer auth (locals.serverId).
 *
 *   POST { channelType, accountId, senderId } → { approved }
 *
 * Spec 204 step 2.4: a replica's workload bearer takes the scoped path instead:
 *   POST { channelType, accountId, cutoverRevision, requestId, generation, codeHash,
 *          bindingRevision } → { replay, receipt } or 409 { refused }
 */
export const POST: RequestHandler = async ({ locals, request }) => {
  const serverId = (locals as Record<string, unknown>).serverId as string | undefined;
  if (!serverId) {
    const workload = await resolveWorkloadIdentity(request.headers.get('authorization'));
    if (!workload) throw error(401, 'Unauthorized');
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const selector = scopedPairingSelector(body);
    const generation = Number(body.generation);
    const bindingRevision = Number(body.bindingRevision);
    if (typeof body.requestId !== 'string' || !/^[0-9a-f-]{36}$/.test(body.requestId))
      throw error(400, 'requestId required');
    if (!Number.isSafeInteger(generation) || generation < 1)
      throw error(400, 'generation required');
    if (!Number.isSafeInteger(bindingRevision) || bindingRevision < 0)
      throw error(400, 'bindingRevision required');
    if (typeof body.codeHash !== 'string' || !body.codeHash) throw error(400, 'codeHash required');
    const input = {
      requestId: body.requestId,
      generation,
      codeHash: body.codeHash,
      bindingRevision,
    };
    return withPairingRefusals(() => approveScopedPairing(workload, selector, input));
  }
  if (!locals.tenantCtx) throw error(401, 'Unauthorized');
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) throw error(401, 'Unknown gateway');

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.channelType !== 'string' || !body.channelType)
    throw error(400, 'channelType required');
  if (typeof body.accountId !== 'string' || !body.accountId) throw error(400, 'accountId required');
  if (typeof body.senderId !== 'string' || !body.senderId) throw error(400, 'senderId required');

  const result = await approvePairingRequest(
    { gatewayId, channelType: body.channelType, accountId: body.accountId },
    body.senderId,
  );
  return json(result);
};

import {
  findOrgGatewayRpc,
  gatewayCallToInstance,
  resolveCredentialsForUser,
  toWsUrl,
  type OrgGatewayRpc,
} from '$lib/server/gateway-rpc';
import { currentBuildChannel } from '$server/gateway-channel';
import { getGatewayUrlForOrg } from '$server/services/gateway.pg.service';
import type { RequestHandler } from '@sveltejs/kit';
import { json, error, isHttpError } from '@sveltejs/kit';
import { getServerCtx } from '$server/auth/core-ctx';
import { importGatewayChannels } from '$server/services/channel-sync.service';

/**
 * Channel DB-sourcing import (#3 step 3b): gateway config.get → upsert the org's
 * accounts into the channels DB. (DB→gateway reconcile is a one-off migration —
 * see scripts/reconcile-channels.ts; future channels are DB-native and applied to
 * the gateway from the UI over the browser's gateway WS.)
 */
export const POST: RequestHandler = async ({ locals, params }) => {
  const ctx = await getServerCtx(locals, params.id!);
  if (!ctx) throw error(401);
  try {
    let call: OrgGatewayRpc['call'];
    if (currentBuildChannel() === 'dev') {
      const gateway = await findOrgGatewayRpc(ctx.tenantId);
      if (!gateway || gateway.gatewayId !== ctx.gatewayId) {
        throw error(
          409,
          'The path gateway differs from the active gateway. Reload the page and retry.',
        );
      }
      call = gateway.call;
    } else {
      // PRD import retains the user's lease → linked row → system → bootstrap chain.
      const creds = await resolveCredentialsForUser(ctx.profileId, ctx.tenantId, 'prd', true);
      const pathUrl = creds.gatewayId ? null : await getGatewayUrlForOrg(params.id!, ctx.tenantId);
      if (
        creds.gatewayId
          ? creds.gatewayId !== ctx.gatewayId
          : !pathUrl || toWsUrl(pathUrl) !== creds.url
      ) {
        throw error(
          409,
          'The path gateway differs from the active gateway. Reload the page and retry.',
        );
      }
      call = (method, args, opts) =>
        gatewayCallToInstance(creds.url, creds.token, method, args, opts);
    }
    const res = await importGatewayChannels(ctx, call);
    return json({ ok: true, ...res });
  } catch (e) {
    if (isHttpError(e)) throw e;
    console.error(`[POST /api/servers/${params.id}/channels/sync]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};

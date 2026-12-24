import type { RequestHandler } from '@sveltejs/kit';
import { json, isHttpError } from '@sveltejs/kit';
import { getCoreDb } from '$server/db/pg-client';
import { resolveAssistantPrincipal } from '$server/auth/assistant-principal';
import { conversationThemes } from '$server/services/crm-conversation-analysis.service';
import type { CoreCtx } from '$server/auth/core-ctx';
import { SENSITIVE_FIELD_LEVEL } from '$lib/permissions';
import { readInstagramProjection } from '$server/services/meta/instagram-request';

/**
 * POST /api/gateway/crm-conversation-themes?agentId=personal-<uuid>[&orgId=<org>]
 *   body: { channel?, since? }
 *
 * Aggregate rollup over `crm_conversation_analysis` (spec 2026-07-17 §2 WP-B)
 * — top pain points, intent distribution, over-answered rate. Answers CENSUS
 * questions ("are we over-explaining vs. what customers ask for?"); see
 * search-crm-conversations for targeted retrieval.
 */
export const POST: RequestHandler = async ({ locals, url, request, platform }) => {
  const { principalId, orgId, capabilities } = await resolveAssistantPrincipal(locals, url);
  if (!capabilities.can('crm', 'view')) {
    return json(
      { error: 'Your role does not permit reading this organization’s CRM data.' },
      { status: 403 },
    );
  }
  // TODO(handoff): Keep restricted roles denied until scoped retrieval/masking is
  // qualified; minion-meta proposals/2026-11-10-crm-conversation-restricted-role-support.md.
  if (capabilities.ownerScoped('crm') || capabilities.fieldLevel('crm') < SENSITIVE_FIELD_LEVEL) {
    return json(
      {
        code: 'CRM_CONVERSATION_SCOPE_UNSUPPORTED',
        error:
          'Conversation analysis is unavailable for roles with record or sensitive-field restrictions.',
      },
      { status: 403 },
    );
  }
  const ctx: CoreCtx = { db: getCoreDb(), tenantId: orgId, profileId: principalId };

  const body = (await request.json().catch(() => ({}))) as { channel?: unknown; since?: unknown };
  const channel = typeof body.channel === 'string' && body.channel ? body.channel : undefined;
  const since = typeof body.since === 'string' && body.since ? body.since : undefined;
  const headers = new Headers();
  const projection = await readInstagramProjection(ctx, platform, () => {
    headers.set('cache-control', 'private, no-store');
  });
  const excludeInstagram = projection?.includeInstagram === false;
  if (excludeInstagram && channel?.toLowerCase() === 'instagram') {
    return json({ code: 'unavailable' }, { status: 404, headers });
  }

  try {
    const themes = await conversationThemes(ctx, {
      channel,
      since,
      ...(excludeInstagram ? { excludeInstagram } : {}),
    });
    return json({ orgId, ...themes }, { headers });
  } catch (e) {
    if (isHttpError(e)) return json({ error: e.body.message }, { status: e.status });
    const message = e instanceof Error ? e.message : 'themes query failed';
    return json({ error: message }, { status: 400 });
  }
};

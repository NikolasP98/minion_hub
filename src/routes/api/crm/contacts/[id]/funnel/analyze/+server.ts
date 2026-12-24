import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { generateObject, NoObjectGeneratedError } from 'ai';
import { z } from 'zod';
import { env } from '$env/dynamic/private';
import { requireDataset } from '$server/auth/dataset-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { readJourneyTarget } from '$server/services/crm-journey.service';
import { ownerFilter, requireOrgCapability } from '$server/services/rbac.service';
import {
  guardInstagramResponse,
  instagramRequestPolicy,
  qualifiedInstagramFetch,
  readInstagramResponseViewer,
} from '$server/services/meta/instagram-request';
import { withLockedInstagramPolicy } from '$server/services/meta/instagram-policy.service';
import { uuidParamOr404 } from '$server/utils/uuid-param';
import {
  getContactTimeline,
  setFunnelStage,
  distinctVisitDates,
} from '$server/services/crm-contacts.service';
import { coerceFunnelStage, type FunnelStage } from '$lib/components/crm/crm-funnel';
import { getOpenRouterModel } from '$server/llm';
import { DEFAULT_AI_MODEL } from '$server/default-ai-model';
import { getTenant } from '$server/services/tenant.service';
import { requireFeature } from '$server/services/entitlements.service';

// Enum + required fields: with all-optional fields gemini-3.5-flash-lite skipped
// confidence/reason and garbled `stage` ("opportunityjson") in 2 of 5 calls.
const funnelResultSchema = z.object({
  stage: z.enum(['lead', 'opportunity', 'customer']),
  confidence: z.number(),
  reason: z.string(),
});

const MODEL =
  env.CRM_FUNNEL_MODEL || env.CRM_CLEANUP_MODEL || env.NOTES_POLISH_MODEL || DEFAULT_AI_MODEL;
const MAX_MSGS = 20;

/**
 * POST /api/crm/contacts/[id]/funnel/analyze
 *   → reads the contact's recent INBOUND messages, classifies their marketing-
 *     funnel position via sentiment/intent analysis, and ADVANCES the stored
 *     stage (advance-only; skipped if a human pinned it). 'loyal' is NOT agent-
 *     decided — it's billing-derived (distinctVisitDates ≥ 2), deferred for now.
 *   ← { stage, confidence, reason, applied, effective }
 */
export const POST: RequestHandler = async ({ locals, params, platform }) => {
  await requireFeature(locals, 'ai');
  const ctx = await requireDataset(locals, 'crm');
  await requireOrgCapability(locals, 'crm', 'edit');
  // The marketing funnel is a business-CRM concept — personal orgs shouldn't
  // even learn the route exists (404, not 403). Same getTenant-by-tenantId
  // pattern as the /pulse kind guard.
  const tenant = await getTenant({ tenantId: ctx.tenantId } as Parameters<typeof getTenant>[0]);
  if (tenant?.kind === 'personal') throw error(404, 'Not found');
  const id = uuidParamOr404(params.id ?? '');
  const [{ policy, runtime }, ownerId] = await Promise.all([
    instagramRequestPolicy(ctx, platform),
    ownerFilter(locals, 'crm'),
  ]);
  const unavailable = () => error(404, 'Funnel analysis unavailable');
  if (policy.mode !== 'legacy' && (policy.mode !== 'qualified' || !policy.enabled || !runtime)) {
    throw unavailable();
  }
  const qualified = policy.mode === 'qualified' ? policy : null;
  const wasAdmin = locals.user?.role === 'admin';
  const target = await withOrgCore(ctx, (tx) => readJourneyTarget(tx, ctx, id));
  if (!target || (ownerId && target.owner_id !== ownerId)) throw unavailable();

  async function bindingCurrent(tx: CoreTx, lockForWrite = false) {
    const caps = await readInstagramResponseViewer(tx, ctx, wasAdmin);
    if (caps && (!caps.can('crm', 'view') || !caps.can('crm', 'edit'))) return false;
    if ((caps?.ownerScoped('crm') ? ctx.profileId : undefined) !== ownerId) return false;
    const currentTarget = await readJourneyTarget(tx, ctx, id, lockForWrite);
    return currentTarget?.owner_id === target?.owner_id;
  }

  async function accept<T>(action: (tx: CoreTx) => Promise<T>, lockForWrite = false) {
    const run = async (tx: CoreTx) => {
      if (!(await bindingCurrent(tx, lockForWrite))) throw unavailable();
      return action(tx);
    };
    if (!qualified) return withOrgCore(ctx, run);
    return withLockedInstagramPolicy(ctx, runtime, (tx, current) => {
      if (
        current.mode !== 'qualified' ||
        !current.enabled ||
        current.revision !== qualified.revision
      )
        throw unavailable();
      return run(tx);
    });
  }

  async function persist<T>(write: (tx: CoreTx) => Promise<T>) {
    await requireFeature(locals, 'ai');
    return accept(write, true);
  }

  async function deliver(body: Record<string, unknown>) {
    await requireFeature(locals, 'ai');
    await accept(async () => {});
    if (qualified) {
      guardInstagramResponse(ctx, platform, runtime, qualified.revision, bindingCurrent);
    }
    return json(body, { headers: { 'cache-control': 'private, no-store' } });
  }

  // Billing-derived Loyal takes precedence when known (stub returns 0 today).
  const visits = await distinctVisitDates(ctx, id);
  if (visits >= 2) {
    const r = await setFunnelStage(
      ctx,
      id,
      'loyal',
      {
        by: 'auto',
        reason: `${visits} distinct visits`,
        confidence: 1,
      },
      persist,
    );
    return deliver({
      stage: 'loyal',
      confidence: 1,
      reason: `${visits} distinct visits`,
      applied: r.applied,
      effective: r.stage,
    });
  }

  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) throw error(503, 'No AI API key configured');

  // Pull recent inbound message bodies from the journey view.
  const rows = await getContactTimeline(ctx, id, 120);
  const inbound = rows
    .filter(
      (r) => r.direction === 'inbound' && typeof r.body === 'string' && (r.body as string).trim(),
    )
    .map((r) => (r.body as string).trim())
    .slice(0, MAX_MSGS)
    .reverse(); // chronological (oldest → newest)

  if (inbound.length === 0) {
    return deliver({ stage: null, confidence: 0, reason: 'no inbound messages', applied: false });
  }

  const transcript = inbound.map((t, i) => `${i + 1}. ${t.slice(0, 500)}`).join('\n');

  const prompt = `You classify where a customer sits in the marketing funnel of a Peruvian aesthetics clinic, based on the contents of THEIR inbound messages (mostly Spanish). Pick exactly ONE stage:

- "lead": generic first contact, greeting, an info request, or comparing/asking about services, price, promos, or availability — interest shown but not ready to act.
- "opportunity": ready to act — wants to book, schedule, reserve, quote, or pay.
- "customer": indicates they have already been treated / are an existing client.

Do NOT output "loyal" (that is decided from billing, not messages). When unsure, choose the EARLIER stage. Base the decision only on what the messages actually say.

Return ONLY a JSON object: {"stage":"lead|opportunity|customer","confidence":0.0,"reason":"short reason"}

Customer's inbound messages (chronological):
${transcript}`;

  // Same loud/quiet split as before: a genuine transport/auth failure still
  // throws 502; a NoObjectGeneratedError (model output didn't fit the schema —
  // the old "regex/JSON.parse failed" case) stays quiet with an empty object.
  const bounded =
    qualified && runtime
      ? {
          mode: 'funnel-v1' as const,
          fetch: qualifiedInstagramFetch(ctx, runtime, qualified.revision, bindingCurrent),
        }
      : undefined;
  let parsed: { stage?: unknown; confidence?: unknown; reason?: unknown } = {};
  try {
    const { object } = await generateObject({
      model: getOpenRouterModel(MODEL, bounded),
      schema: funnelResultSchema,
      prompt,
      temperature: 0,
    });
    parsed = object;
  } catch (e) {
    if (!NoObjectGeneratedError.isInstance(e)) {
      await accept(async () => {});
      throw error(502, e instanceof Error ? e.message : 'AI analysis failed');
    }
  }

  const coerced = coerceFunnelStage(parsed.stage); // accepts legacy ids too
  const detected: FunnelStage | null = coerced && coerced !== 'loyal' ? coerced : null;
  const confidence =
    typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 200) : '';

  if (!detected) {
    return deliver({ stage: null, confidence, reason: reason || 'unclassified', applied: false });
  }

  const r = await setFunnelStage(ctx, id, detected, { by: 'agent', reason, confidence }, persist);
  return deliver({
    stage: detected,
    confidence,
    reason,
    applied: r.applied,
    effective: r.stage,
    model: MODEL,
  });
};

import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { datasetCtx, isDenied, requireDataset } from '$server/auth/dataset-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { analyzeJourney, readJourneyTarget } from '$server/services/crm-journey.service';
import { requireFeature } from '$server/services/entitlements.service';
import { ownerFilter, requireOrgCapability } from '$server/services/rbac.service';
import {
  guardInstagramResponse,
  instagramRequestPolicy,
  qualifiedInstagramFetch,
  readInstagramResponseViewer,
} from '$server/services/meta/instagram-request';
import { withLockedInstagramPolicy } from '$server/services/meta/instagram-policy.service';
import { uuidParamOr404 } from '$server/utils/uuid-param';

/** POST /api/crm/contacts/[id]/journey/analyze — AI-infer journey milestones
 *  from visible conversation context. Restricted results are a preview. */
export const POST: RequestHandler = async ({ locals, params, platform }) => {
  await requireFeature(locals, 'ai');
  const ctx = await requireDataset(locals, 'crm');
  await requireOrgCapability(locals, 'crm', 'edit');
  const id = uuidParamOr404(params.id ?? '');
  const [ownerId, finance, { policy, runtime }] = await Promise.all([
    ownerFilter(locals, 'crm'),
    datasetCtx(locals, 'finance'),
    instagramRequestPolicy(ctx, platform),
  ]);
  if (policy.mode === 'unqualified' || (policy.mode === 'qualified' && !runtime)) {
    throw error(404, 'Journey analysis unavailable');
  }
  const target = await withOrgCore(ctx, (tx) => readJourneyTarget(tx, ctx, id));
  if (!target || (ownerId && target.owner_id !== ownerId)) throw error(404, 'Contact not found');
  const targetOwnerId = target.owner_id;

  const wasAdmin = locals.user?.role === 'admin';
  const allowFinance = !isDenied(finance);
  async function bindingCurrent(tx: CoreTx, lockForWrite = false) {
    const caps = await readInstagramResponseViewer(tx, ctx, wasAdmin);
    if (caps && (!caps.can('crm', 'view') || !caps.can('crm', 'edit'))) return false;
    if ((caps?.ownerScoped('crm') ? ctx.profileId : undefined) !== ownerId) return false;
    if (allowFinance && caps && !caps.can('finance', 'view')) return false;
    return (await readJourneyTarget(tx, ctx, id, lockForWrite))?.owner_id === targetOwnerId;
  }

  const qualified = policy.mode === 'qualified' ? policy : undefined;
  const excludeInstagram = qualified?.enabled === false;
  const milestones = await analyzeJourney(ctx, id, {
    allowFinance,
    excludeInstagram,
    fetch:
      qualified && runtime
        ? qualifiedInstagramFetch(
            ctx,
            runtime,
            qualified.revision,
            bindingCurrent,
            qualified.enabled,
          )
        : undefined,
    async persist(write) {
      await requireFeature(locals, 'ai');
      const accept = async (tx: CoreTx) => {
        if (!(await bindingCurrent(tx, true))) throw error(404, 'Journey analysis unavailable');
        if (!(await write(tx))) throw error(404, 'Journey analysis unavailable');
      };
      if (!qualified) return withOrgCore(ctx, accept);
      return withLockedInstagramPolicy(ctx, runtime, (tx, current) => {
        if (
          current.mode !== 'qualified' ||
          !current.enabled ||
          current.revision !== qualified.revision
        ) {
          throw error(404, 'Journey analysis unavailable');
        }
        return accept(tx);
      });
    },
  });

  await requireFeature(locals, 'ai');
  if (qualified) {
    guardInstagramResponse(
      ctx,
      platform,
      runtime,
      qualified.revision,
      bindingCurrent,
      qualified.enabled,
    );
  } else if (!(await withOrgCore(ctx, bindingCurrent))) {
    throw error(404, 'Journey analysis unavailable');
  }
  return json(
    { milestones, ...(excludeInstagram ? { preview: true } : {}) },
    { headers: { 'cache-control': 'private, no-store' } },
  );
};

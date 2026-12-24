import { fail } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import type { Actions, PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { hasOrgCapability, requireOrgCapability } from '$server/services/rbac.service';
import {
  bustSocialsCache,
  listConnections,
  listAssetsWithStatus,
  syncJobHistory,
} from '$server/services/meta/meta-insights.service';
import {
  createInstagramIntent,
  verifyInstagramIntent,
} from '$server/services/meta/instagram-intent';
import {
  instagramRequestPolicy,
  guardInstagramResponse,
  instagramWriterRuntime,
} from '$server/services/meta/instagram-request';
import { updateInstagramPreference } from '$server/services/meta/instagram-policy.service';
import {
  instagramQaRedirectUri,
  prepareInstagramOAuth,
} from '$server/services/meta/instagram-qualified-oauth';

export const load: PageServerLoad = async ({ locals, platform, depends, setHeaders, url }) => {
  const ctx = await datasetCtx(locals, 'ads');
  if (isDenied(ctx)) return { ads: ctx }; // rendered by DataSource (spec 039)
  depends('ads:settings');
  depends('app:plugins');
  const { runtime, policy } = await instagramRequestPolicy(ctx, platform);
  const includeInstagram =
    policy.mode === 'legacy' || (policy.mode === 'qualified' && policy.enabled);
  let instagramIntent: string | null = null;
  let instagramConnectAllowed = policy.mode === 'legacy';
  if (policy.mode !== 'legacy') setHeaders({ 'cache-control': 'private, no-store' });
  if (policy.mode === 'qualified') {
    if (policy.enabled) {
      guardInstagramResponse(ctx, platform, runtime, policy.revision);
      if (runtime && instagramQaRedirectUri(url)) {
        instagramConnectAllowed = Boolean(
          await prepareInstagramOAuth(
            ctx,
            runtime,
            policy.revision,
            locals.user?.role === 'admin',
          ).catch(() => null),
        );
      }
    }
    if (
      ctx.profileId &&
      (await hasOrgCapability(locals, 'settings', 'manage')) &&
      (await hasOrgCapability(locals, 'ads', 'manage'))
    ) {
      instagramIntent = createInstagramIntent(
        { orgId: ctx.tenantId, viewerScope: ctx.profileId },
        policy.revision,
        env.HUB_INSTAGRAM_INTENT_SECRET ?? '',
      );
    }
  }

  const [connections, assets, jobs] = await Promise.all([
    listConnections(ctx, includeInstagram),
    listAssetsWithStatus(ctx, includeInstagram),
    syncJobHistory(ctx, { limit: 20, includeInstagram }),
  ]);

  return {
    ads: { connections, assets, jobs, includeInstagram, instagramIntent, instagramConnectAllowed },
  };
};

export const actions: Actions = {
  instagram: async ({ locals, request, platform }) => {
    const ctx = await datasetCtx(locals, 'ads');
    if (isDenied(ctx) || !ctx.profileId) return fail(403, { instagramError: 'unavailable' });
    await requireOrgCapability(locals, 'settings', 'manage');
    await requireOrgCapability(locals, 'ads', 'manage');

    const form = await request.formData();
    const token = form.get('intent');
    const enabled = form.get('enabled');
    if (typeof token !== 'string' || (enabled !== 'true' && enabled !== 'false')) {
      return fail(400, { instagramError: 'unavailable' });
    }
    const intent = verifyInstagramIntent(
      token,
      {
        orgId: ctx.tenantId,
        viewerScope: ctx.profileId,
      },
      env.HUB_INSTAGRAM_INTENT_SECRET ?? '',
    );
    if (!intent) return fail(409, { instagramError: 'stale' });

    const saved = await updateInstagramPreference(
      ctx,
      instagramWriterRuntime(platform),
      intent.revision,
      enabled === 'true',
    );
    if (saved.status === 'unavailable') return fail(403, { instagramError: 'unavailable' });
    if (saved.status === 'conflict') return fail(409, { instagramError: 'stale' });
    if (saved.status === 'changed') await bustSocialsCache(ctx.tenantId);
    return { instagramSaved: true };
  },
};

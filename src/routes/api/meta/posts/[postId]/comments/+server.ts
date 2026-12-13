import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { igMediaComments, fbPostComments } from '$server/services/meta/graph-read';
import { mapIgComments, mapFbComments, type Comment } from './comment-mapping';
import { resolvePostToken, resolveQualifiedPostToken } from '../post-token';
import {
  guardInstagramResponse,
  instagramRequestPolicy,
  qualifiedInstagramFetch,
  readInstagramResponseViewer,
} from '$server/services/meta/instagram-request';

/**
 * GET /api/meta/posts/[postId]/comments — comments panel for the post detail
 * page (spec 2026-07-05-socials-rename-detail-pages.md §5.4). Sibling of the
 * /media endpoint — same read gate + token resolution. FB comment reads are
 * expected to permission-deny (pages_read_user_content unconfirmed); IG is
 * unverified — the first live view IS the smoke test, so any denial/failure
 * degrades to `{ available: false, comments: [] }` (200), never a user-facing
 * error.
 */
export const GET: RequestHandler = async ({ locals, params, platform }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401, 'Authentication required');
  await requireOrgCapability(locals, 'ads', 'view');

  const postId = decodeURIComponent(params.postId ?? '');
  const { runtime, policy } = await instagramRequestPolicy(ctx, platform);
  const headers = {
    'cache-control': policy.mode === 'legacy' ? 'private, max-age=300' : 'private, no-store',
  };
  const instagramAllowed = policy.mode === 'qualified' && policy.enabled;
  const qualified =
    policy.mode === 'legacy'
      ? null
      : await resolveQualifiedPostToken(ctx, postId, 'comments', instagramAllowed);
  if (policy.mode !== 'legacy' && !qualified)
    return json({ available: false, comments: [] }, { status: 404, headers });

  try {
    const resolved = qualified ?? (await resolvePostToken(ctx, postId));
    if (!resolved) return json({ available: false, comments: [] }, { headers });

    let comments: Comment[];
    if (resolved.platform === 'ig') {
      let fetchImpl: typeof fetch | undefined;
      if (qualified?.platform === 'ig' && instagramAllowed && runtime) {
        fetchImpl = qualifiedInstagramFetch(ctx, runtime, policy.revision, qualified.current);
        const wasAdmin = locals.user?.role === 'admin';
        guardInstagramResponse(ctx, platform, runtime, policy.revision, async (tx) => {
          const viewer = await readInstagramResponseViewer(tx, ctx, wasAdmin);
          return (!viewer || viewer.can('ads', 'view')) && (await qualified.current(tx));
        });
      }
      const res = fetchImpl
        ? await igMediaComments(postId, resolved.token, { fetchImpl })
        : await igMediaComments(postId, resolved.token);
      if (!res.ok || !res.data) {
        console.log('[meta/posts/comments] ig smoke test: denied/failed', {
          postId,
          error: res.error,
        });
        return json({ available: false, comments: [] }, { headers });
      }
      comments = mapIgComments(res.data);
      console.log('[meta/posts/comments] ig smoke test: served', {
        postId,
        count: comments.length,
      });
    } else {
      const res = await fbPostComments(postId, resolved.token, { appSecret: env.META_APP_SECRET });
      if (!res.ok || !res.data) {
        console.log(
          '[meta/posts/comments] fb smoke test: denied (expected — pages_read_user_content)',
          { postId, error: res.error },
        );
        return json({ available: false, comments: [] }, { headers });
      }
      comments = mapFbComments(res.data);
      console.log('[meta/posts/comments] fb smoke test: served', {
        postId,
        count: comments.length,
      });
    }
    return json({ available: true, comments }, { headers });
  } catch (err) {
    console.log('[meta/posts/comments] enrichment failed, degrading to unavailable', {
      postId,
      err,
    });
    return json({ available: false, comments: [] }, { headers });
  }
};

import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { getPostDetail } from '$server/services/meta/meta-insights.service';
import { readInstagramProjection } from '$server/services/meta/instagram-request';

export const load: PageServerLoad = async ({ locals, params, platform, depends, setHeaders }) => {
  const ctx = await datasetCtx(locals, 'ads');
  if (isDenied(ctx)) return { ads: ctx }; // rendered by DataSource (spec 039)
  depends('app:plugins');
  const projection = await readInstagramProjection(ctx, platform, setHeaders);
  const postId = decodeURIComponent(params.postId);
  const post = await getPostDetail(ctx, postId, projection);
  if (!post) throw error(404, 'Post not found');

  return { ads: { post } };
};

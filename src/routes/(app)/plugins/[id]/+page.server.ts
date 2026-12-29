import type { PageServerLoad } from './$types';
import { loadPluginControlCenter } from '$lib/server/plugin-control-center';

export const load: PageServerLoad = ({ params, url, locals, depends }) => {
  depends?.(`plugin-screen:${params.id}`);
  return loadPluginControlCenter(params.id, locals, url.origin);
};

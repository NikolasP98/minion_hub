import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/** Resolve the catalog entry before mounting; initial navigation can cancel a mount-time goto. */
export const load: PageServerLoad = ({ url }) => {
  redirect(303, `${url.pathname.replace(/\/$/, '')}/plugins`);
};

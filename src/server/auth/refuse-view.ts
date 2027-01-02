import { error, redirect } from '@sveltejs/kit';

/** The role may not view this: Home with a notice for a page navigation, 403 for everything else. */
export function refuseView(locals: App.Locals, message: string): never {
  if (locals.deniedHome) redirect(303, locals.deniedHome);
  error(403, message);
}

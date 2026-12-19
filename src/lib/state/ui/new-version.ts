import * as m from '$lib/paraglide/messages';
import { toastInfo } from './toast.svelte';

let shown = false;

/**
 * A newer build is deployed (`updated.current`): ask once per tab to reload. Never
 * reloads by itself, so an unsaved form is not lost; navigations and record peeks
 * already switch to a full load on their own (+layout.svelte, peek.svelte.ts).
 */
export function notifyNewVersion(): void {
  if (shown) return;
  shown = true;
  toastInfo(m.app_new_version(), undefined, {
    duration: Infinity,
    action: { label: m.app_new_version_reload(), onClick: () => location.reload() },
  });
}

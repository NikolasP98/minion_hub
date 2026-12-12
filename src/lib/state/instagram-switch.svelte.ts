import { invalidate } from '$app/navigation';
import { page } from '$app/state';

/** Recheck at focus and within five seconds for an online foreground cohort tab. */
export function watchInstagramSwitch(): () => void {
  let pending = false;
  const refresh = async () => {
    if (!page.data.instagramState || document.visibilityState !== 'visible' || pending) return;
    pending = true;
    try {
      await invalidate('app:plugins');
    } catch {
      // The next online focus or interval rechecks the authority.
    } finally {
      pending = false;
    }
  };
  const interval = window.setInterval(refresh, 5_000);
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  return () => {
    window.clearInterval(interval);
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', refresh);
  };
}

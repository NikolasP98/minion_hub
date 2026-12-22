import { canonicalPath } from '$lib/canonical-path';

export function isClinicPrivatePath(pathname: string) {
  const path = canonicalPath(pathname);
  return path === '/clinic' || path.startsWith('/clinic/');
}

/** A new document keeps the general workspace recorder out of the clinic. */
export function crossesClinicPrivacyBoundary(from: URL | null, to: URL | null) {
  return Boolean(
    from &&
    to &&
    from.origin === to.origin &&
    isClinicPrivatePath(from.pathname) !== isClinicPrivatePath(to.pathname),
  );
}

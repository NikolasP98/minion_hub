import { env } from '$env/dynamic/public';

export function isCustomPagePath(path: string): boolean {
  return path === '/home/pages' || path.startsWith('/home/pages/');
}

/** TODO(handoff): activate only alongside the separately qualified storage
 * schema. This draft's review-only DDL is not in the migration runner
 * (minion-meta spec 164). Legacy Sandbox does not use this switch. */
export function customPagesEnabled(): boolean {
  return env.PUBLIC_CUSTOM_PAGES_ENABLED === 'true';
}

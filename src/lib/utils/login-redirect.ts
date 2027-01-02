import { normalizeInternalHref } from './internal-href';

export function normalizeLoginRedirect(requested: string | null, origin: string): string | null {
  return requested === '/' ? null : normalizeInternalHref(requested, origin);
}

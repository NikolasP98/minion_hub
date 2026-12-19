import { parseDateKey } from '$lib/time/zoned';
import { DEFAULT_GRAPH_BASE_URL } from './graph-read';
import type { MetaSyncOutcome } from './meta-sync.service';

/** `cs` = the ads sync's current time-window since-date (chunked pulls only);
 *  `f` = consecutive failed attempts at that window (parked-for-retry). */
export type Resume = { i: number; next?: string; cs?: string; f?: number };
export function parseResume(pageCursor: string | null): Resume {
  if (!pageCursor) return { i: 0 };
  try {
    const p = JSON.parse(pageCursor) as Partial<Resume>;
    return typeof p.i === 'number' ? { i: p.i, next: p.next, cs: p.cs, f: p.f } : { i: 0 };
  } catch {
    return { i: 0 };
  }
}

export function sanitizeGraphPagingUrl(nextUrl: string | undefined): string | undefined {
  if (!nextUrl) return undefined;
  try {
    const url = new URL(nextUrl);
    url.searchParams.delete('access_token');
    url.searchParams.delete('appsecret_proof');
    return url.toString();
  } catch {
    return undefined;
  }
}

export const serializeResume = (r: Resume): string =>
  JSON.stringify({ ...r, next: sanitizeGraphPagingUrl(r.next) });

/** Advance from an already persisted page, even when that terminal page used
 * the entire slice budget. Missing next-page is exhaustion, never page one. */
export function cursorAfterPage(options: {
  i: number;
  targetCount: number;
  nextPage?: string;
  currentWindow?: string;
  nextWindow?: string;
}): string | null {
  if (options.nextPage) {
    const next = sanitizeGraphPagingUrl(options.nextPage);
    if (!next) throw new Error('Invalid Meta paging cursor');
    return serializeResume({ i: options.i, next, cs: options.currentWindow });
  }
  if (options.nextWindow) return serializeResume({ i: options.i, cs: options.nextWindow });
  if (options.i + 1 < options.targetCount) return serializeResume({ i: options.i + 1 });
  return null;
}

type AdsCursorIdentity = {
  account: number;
  window: string | null;
  page: string | null;
  retrying: boolean;
};

/** Comparison only. Never store or fetch the sorted URL. */
function adsPageIdentity(next: string): string | null {
  const sanitized = sanitizeGraphPagingUrl(next);
  if (!sanitized) return null;
  const url = new URL(sanitized);
  if (
    url.protocol !== 'https:' ||
    url.origin !== DEFAULT_GRAPH_BASE_URL ||
    url.username ||
    url.password ||
    url.hash
  )
    return null;
  const after = url.searchParams.getAll('after');
  if (!after.length || after.some((token) => !token.trim())) return null;
  // Stable by name: retain the order and multiplicity of values for each repeated key.
  url.searchParams.sort();
  return url.href;
}

function readAdsCursorIdentity(cursor: string): AdsCursorIdentity | null {
  let value: unknown;
  try {
    value = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (
    Object.keys(value).some((key) => key !== 'i' && key !== 'cs' && key !== 'next' && key !== 'f')
  )
    return null;
  const { i, cs, next, f } = value as Record<string, unknown>;
  if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 0) return null;
  if (cs !== undefined && (typeof cs !== 'string' || !parseDateKey(cs))) return null;
  if (next !== undefined && (typeof next !== 'string' || cs === undefined)) return null;
  if (
    f !== undefined &&
    (typeof f !== 'number' ||
      !Number.isSafeInteger(f) ||
      f < 1 ||
      cs === undefined ||
      next !== undefined)
  )
    return null;
  const page = next === undefined ? null : adsPageIdentity(next);
  if (next !== undefined && !page) return null;
  return { account: i, window: cs ?? null, page, retrying: f !== undefined };
}

/** Compare adjacent committed-cursor positions, not the history of opaque Graph tokens. */
export function hasAdsCursorProgress(previous: string | null, current: string): boolean {
  const from =
    previous === null ? { account: 0, window: null, page: null } : readAdsCursorIdentity(previous);
  const to = readAdsCursorIdentity(current);
  if (!from || !to || to.retrying) return false;
  if (from.account !== to.account) return to.account > from.account;
  if (from.window !== to.window)
    return to.window !== null && (from.window === null || to.window > from.window);
  return to.page !== null && to.page !== from.page;
}

/** The body reports age since the last completed job. HTTP 503 signals an
 * org/kind that is still stale after this tick and did not progress in it. */
export const SYNC_STALE_ALERT_MS = 24 * 60 * 60_000;
export function tickStatus(
  results: ReadonlyArray<{
    orgId: string;
    kind: string;
    ok: boolean;
    outcome: MetaSyncOutcome;
  }>,
  stale: readonly string[],
): 200 | 500 | 503 {
  const attempted = results.filter((r) => r.outcome !== 'skipped' && r.outcome !== 'paused');
  if (attempted.length > 0 && attempted.every((r) => r.outcome === 'failed')) return 500;
  const progressed = new Set(results.filter((r) => r.ok).map((r) => `${r.orgId}:${r.kind}`));
  return stale.some((key) => !progressed.has(key)) ? 503 : 200;
}

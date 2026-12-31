import { env } from '$env/dynamic/private';

const DEFAULT_BASE = env.SUSII_API_BASE || 'https://api.susii.com';

/** Per-request timeout — a hung SUSII response aborts instead of parking the worker forever. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Backoff schedule for retryable failures (timeout / 429 / 5xx). */
const RETRY_BACKOFF_MS = [1_000, 4_000, 12_000];
/** Gentle pacing between page fetches so the fast batched sync doesn't trip SUSII rate-limiting. */
const PAGE_DELAY_MS = 300;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type SusiiResponse<T> = { ok: true; status: number; body: T } | { ok: false; status: number };
type SalesPage = { results?: unknown[]; next?: string | null };

export class SusiiResponseError extends Error {
  constructor(
    readonly operation: 'login' | 'sales',
    readonly status: number,
  ) {
    super(`susii ${operation === 'login' ? 'login' : 'sales fetch'} failed: ${status}`);
  }
}

export class SusiiPagingError extends Error {
  constructor() {
    super('invalid Susii paging address');
  }
}

export class SusiiClient {
  private token: string | null = null;
  private readonly base: string;
  constructor(
    private creds: { username: string; password: string; baseUrl?: string },
    private probeOnly = false,
  ) {
    this.base = creds.baseUrl ?? DEFAULT_BASE;
  }

  /** fetch + AbortController timeout. Throws on timeout (AbortError) or network error. */
  private async fetchOnce<T>(url: string, init?: RequestInit): Promise<SusiiResponse<T>> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.probeOnly ? 5_000 : REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal, redirect: 'error' });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return { ok: false, status: res.status };
      }
      return { ok: true, status: res.status, body: (await res.json()) as T };
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * fetch with timeout + retry/backoff. Retries on a network/timeout error or a
   * retryable status (429, 5xx); a 4xx other than 429 is returned to the caller
   * (non-retryable). After the backoff schedule is exhausted, the last error/response
   * surfaces so advanceJob fails the page with the cursor preserved (resume retries it).
   */
  private async fetchRetry<T>(url: string, init?: RequestInit): Promise<SusiiResponse<T>> {
    if (this.probeOnly) return this.fetchOnce<T>(url, init);
    let lastErr: unknown;
    for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
      try {
        const res = await this.fetchOnce<T>(url, init);
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`susii ${res.status}`);
          if (attempt < RETRY_BACKOFF_MS.length) {
            await sleep(RETRY_BACKOFF_MS[attempt]);
            continue;
          }
          return res; // exhausted — let the caller treat as a failure
        }
        return res;
      } catch (e) {
        lastErr = e; // timeout (AbortError) or network failure
        if (attempt < RETRY_BACKOFF_MS.length) {
          await sleep(RETRY_BACKOFF_MS[attempt]);
          continue;
        }
        throw lastErr instanceof Error ? lastErr : new Error('susii request failed');
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('susii request failed');
  }

  async login(): Promise<void> {
    const res = await this.fetchRetry<{ key: string }>(`${this.base}/auth/login/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: this.creds.username, password: this.creds.password }),
    });
    if (!res.ok) throw new SusiiResponseError('login', res.status);
    this.token = res.body.key;
  }

  private async authedGet<T>(url: string): Promise<SusiiResponse<T>> {
    if (!this.token) await this.login();
    let res = await this.fetchRetry<T>(url, { headers: { Authorization: `Token ${this.token}` } });
    if (res.status === 401 && !this.probeOnly) {
      await this.login();
      res = await this.fetchRetry<T>(url, { headers: { Authorization: `Token ${this.token}` } });
    }
    return res;
  }

  private buildSalesUrl(opts: { businessId: number; since?: string; pageSize?: number }): string {
    const u = new URL(`${this.base}/v1/sales/sales/`);
    u.searchParams.set('business', String(opts.businessId));
    u.searchParams.set('page_size', String(opts.pageSize ?? 100));
    if (opts.since) u.searchParams.set('modified_after', opts.since);
    return u.toString();
  }

  private salesPageAddress(next: string, businessId: number): string {
    const target = new URL(`${this.base}/v1/sales/sales/`);
    let page: URL;
    try {
      page = new URL(next, target);
    } catch {
      throw new SusiiPagingError();
    }
    const business = page.searchParams.getAll('business');
    if (
      page.origin !== target.origin ||
      page.pathname !== target.pathname ||
      page.username ||
      page.password ||
      page.hash ||
      business.length > 1 ||
      (business.length === 1 && business[0] !== String(businessId))
    ) {
      throw new SusiiPagingError();
    }
    if (!business.length) page.searchParams.set('business', String(businessId));
    return page.toString();
  }

  async *salesPages(opts: {
    businessId: number;
    since?: string;
    pageSize?: number;
    cursor?: string | null;
  }): AsyncIterable<{ results: unknown[]; next: string | null }> {
    let next: string | null = opts.cursor ?? this.buildSalesUrl(opts);
    let first = true;
    while (next) {
      if (!first) await sleep(PAGE_DELAY_MS); // pace requests to avoid rate-limiting
      first = false;
      const res: SusiiResponse<SalesPage> = await this.authedGet<SalesPage>(
        this.salesPageAddress(next, opts.businessId),
      );
      if (!res.ok) throw new SusiiResponseError('sales', res.status);
      next = res.body.next ? this.salesPageAddress(res.body.next, opts.businessId) : null;
      yield { results: res.body.results ?? [], next };
    }
  }

  async count(opts: { businessId: number; since?: string }): Promise<number | null> {
    const url = this.buildSalesUrl({ ...opts, pageSize: 1 });
    const res = await this.authedGet<{ count?: number }>(url);
    if (!res.ok && this.probeOnly) throw new SusiiResponseError('sales', res.status);
    return res.ok && typeof res.body.count === 'number' ? res.body.count : null;
  }
}

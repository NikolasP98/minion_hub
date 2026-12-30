import { describe, it, expect, vi, afterEach } from 'vitest';
import { probeSusiiCredentials, susiiConnector } from './susii-connector';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
afterEach(() => vi.restoreAllMocks());

const opts = { config: { businessId: 17 }, secrets: { username: 'u', password: 'p' } };

describe('susiiConnector.pullPages', () => {
  it('maps each page of sales to canonical invoices and passes through the cursor', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' }))
      .mockResolvedValueOnce(
        jsonResponse({
          count: 1,
          next: 'https://api.susii.com/v1/sales/sales/?business=17&page=2',
          results: [{ id: 1, is_paid: true, client: null }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ count: 1, next: null, results: [{ id: 2, is_paid: false, client: null }] }),
      );
    const pages = [];
    for await (const p of susiiConnector.pullPages(opts)) pages.push(p);
    expect(pages[0].invoices[0].providerRef).toBe('1');
    expect(pages[0].cursor).toBe('https://api.susii.com/v1/sales/sales/?business=17&page=2');
    expect(pages[1].cursor).toBeNull();
  });
});

describe('susiiConnector.count', () => {
  it('delegates to SusiiClient.count', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' }))
      .mockResolvedValueOnce(jsonResponse({ count: 42, next: null, results: [] }));
    expect(await susiiConnector.count!(opts)).toBe(42);
  });
});

describe('probeSusiiCredentials', () => {
  it('uses a count read for the selected business without fetching more pages', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'fixture-token' }))
      .mockResolvedValueOnce(jsonResponse({ count: 42, next: '/unused' }));
    expect(await probeSusiiCredentials(opts.config, () => opts.secrets)).toMatchObject({
      status: 'valid',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [read, init] = fetch.mock.calls[1]!;
    expect(new URL(String(read)).searchParams.get('business')).toBe('17');
    expect(new URL(String(read)).searchParams.get('page_size')).toBe('1');
    expect(init?.method).toBeUndefined();
  });

  it('classifies refused business access without returning the provider response', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'fixture-token' }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'fixture-sensitive-provider-response' }, 403));
    const probe = await probeSusiiCredentials(opts.config, () => opts.secrets);
    expect(probe).toEqual({
      status: 'invalid',
      message: 'Susii refused the login or access to this business.',
    });
  });
});

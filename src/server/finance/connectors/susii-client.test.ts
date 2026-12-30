import { describe, it, expect, vi, afterEach } from 'vitest';
import { SusiiClient } from './susii-client';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SusiiClient', () => {
  it('logs in (DRF Token) and paginates sales following .next, yielding {results,next}', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' }))
      .mockResolvedValueOnce(
        jsonResponse({
          count: 2,
          next: 'https://api.susii.com/v1/sales/sales/?page=2',
          results: [{ id: 1 }],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ count: 2, next: null, results: [{ id: 2 }] }));
    const c = new SusiiClient({ username: 'u', password: 'p' });
    const pages: Array<{ results: unknown[]; next: string | null }> = [];
    for await (const page of c.salesPages({ businessId: 5922 })) pages.push(page);
    expect(pages.map((p) => p.results).flat()).toEqual([{ id: 1 }, { id: 2 }]);
    expect(pages[0].next).toBe('https://api.susii.com/v1/sales/sales/?page=2&business=5922');
    expect(pages[1].next).toBeNull();
    expect((fetchMock.mock.calls[1][1] as RequestInit).headers).toMatchObject({
      Authorization: 'Token TOK',
    });
  });

  it('resumes from a cursor URL instead of building the first page', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' }))
      .mockResolvedValueOnce(jsonResponse({ count: 9, next: null, results: [{ id: 7 }] }));
    const c = new SusiiClient({ username: 'u', password: 'p' });
    const pages = [];
    for await (const p of c.salesPages({
      businessId: 5922,
      cursor: 'https://api.susii.com/v1/sales/sales/?page=3',
    }))
      pages.push(p);
    expect(pages[0].results).toEqual([{ id: 7 }]);
    // The cursor keeps its page and receives the selected business scope.
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.susii.com/v1/sales/sales/?page=3&business=5922',
    );
  });

  it('count() reads DRF count from a page_size=1 probe', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' }))
      .mockResolvedValueOnce(jsonResponse({ count: 1234, next: null, results: [] }));
    const c = new SusiiClient({ username: 'u', password: 'p' });
    expect(await c.count({ businessId: 5922 })).toBe(1234);
  });

  it('retries a 429 (rate-limit) with backoff, then succeeds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' })) // login
      .mockResolvedValueOnce(jsonResponse({}, 429)) // GET attempt 1 → rate-limited
      .mockResolvedValueOnce(jsonResponse({ count: 5 })); // GET attempt 2 → ok
    const c = new SusiiClient({ username: 'u', password: 'p' });
    const p = c.count({ businessId: 5922 });
    await vi.runAllTimersAsync(); // flush abort-timers + the 1s backoff sleep
    await expect(p).resolves.toBe(5);
    expect(fetchMock).toHaveBeenCalledTimes(3); // login + 2 GET attempts
  });

  it('retries a hung/failed request (timeout → AbortError) then succeeds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'TOK' })) // login
      .mockRejectedValueOnce(new Error('The operation was aborted')) // GET attempt 1 → timeout
      .mockResolvedValueOnce(jsonResponse({ count: 9 })); // GET attempt 2 → ok
    const c = new SusiiClient({ username: 'u', password: 'p' });
    const p = c.count({ businessId: 5922 });
    await vi.runAllTimersAsync();
    await expect(p).resolves.toBe(9);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('Susii paging input', () => {
  it.each([
    'https://other.example/v1/sales/sales/?business=1&page=2',
    'https://susii.example/v1/sales/sales/?business=2&page=2',
    'https://susii.example/v1/sales/sales/?business=1&business=2&page=2',
  ])('refuses a next address outside the original sales scope', async (next) => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'fixture' }))
      .mockResolvedValueOnce(jsonResponse({ next, results: [] }))
      .mockResolvedValueOnce(jsonResponse({ next: null, results: [] }));
    const client = new SusiiClient({
      username: 'u',
      password: 'p',
      baseUrl: 'https://susii.example',
    });
    const pull = async () => {
      for await (const _ of client.salesPages({ businessId: 1 })) {
      }
    };
    await expect(pull()).rejects.toThrow(/paging/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('applies the timeout while reading a stalled body and retries the read', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ key: 'fixture' }))
      .mockImplementationOnce(
        async (_url, init) =>
          new Response(
            new ReadableStream({
              start(controller) {
                init!.signal!.addEventListener('abort', () =>
                  controller.error(init!.signal!.reason),
                );
              },
            }),
          ),
      )
      .mockResolvedValueOnce(jsonResponse({ count: 5 }));
    const client = new SusiiClient({
      username: 'u',
      password: 'p',
      baseUrl: 'https://susii.example',
    });
    const result = client.count({ businessId: 1 });
    const outcome = result.then((count) => ({ count }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toEqual({ count: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

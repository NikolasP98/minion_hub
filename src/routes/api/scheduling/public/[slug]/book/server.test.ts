import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  publicBook: vi.fn(),
  bookSiteSession: vi.fn(),
  publicSlots: vi.fn(),
  siteSessionSlots: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$server/services/scheduling-public.service', () => ({
  publicBook: mocks.publicBook,
  bookSiteSession: mocks.bookSiteSession,
  publicSlots: mocks.publicSlots,
  siteSessionSlots: mocks.siteSessionSlots,
}));

vi.mock('$server/auth/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { PosError } from '$server/services/pos.service';
import { GET } from '../slots/+server';
import { POST } from './+server';

const VALID_BODY = {
  eventTypeId: 'et-1',
  start: '2026-01-01T10:00:00.000Z',
  name: 'Jane Doe',
};

function makeEvent(opts: { slug?: string; body?: unknown; ip?: string; token?: string }) {
  const url = new URL('https://hub.test/api/scheduling/public/faces-sculptors/book');
  const request = new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(opts.token ? { authorization: 'Bearer ' + opts.token } : {}),
    },
    body: JSON.stringify(opts.body ?? VALID_BODY),
  });
  return {
    params: { slug: opts.slug ?? 'faces-sculptors' },
    request,
    getClientAddress: () => opts.ip ?? '203.0.113.1',
  } as unknown as Parameters<typeof POST>[0];
}

describe('POST /api/scheduling/public/[slug]/book', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkRateLimit.mockReturnValue(true);
    mocks.publicBook.mockResolvedValue({ uid: 'bk-1', status: 'confirmed' });
  });

  it('429s with a readable message when rate-limited, before touching publicBook', async () => {
    mocks.checkRateLimit.mockReturnValueOnce(false);
    await expect(POST(makeEvent({}))).rejects.toMatchObject({
      status: 429,
      body: { message: expect.stringMatching(/too many/i) },
    });
    expect(mocks.publicBook).not.toHaveBeenCalled();
  });

  it('keys the limiter on IP + slug, not IP alone', async () => {
    await POST(makeEvent({ slug: 'link-a', ip: '203.0.113.1' }));
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('public-book:203.0.113.1:link-a', 10);
  });

  it('happy path calls through to publicBook once under the limit', async () => {
    const res = await POST(makeEvent({}));
    const body = await res.json();
    expect(body).toEqual({ ok: true, uid: 'bk-1', status: 'confirmed' });
  });

  const ATTR = {
    door: 'book:11111111-1111-1111-1111-111111111111',
    utm_source: 'instagram',
    at: '2026-10-25T10:00:00.000Z',
  };

  it('503s with the code when stock is busy for a moment', async () => {
    mocks.publicBook.mockRejectedValueOnce(new PosError('busy', 'stock_busy'));
    await expect(POST(makeEvent({}))).rejects.toMatchObject({
      status: 503,
      body: { code: 'stock_busy' },
    });
  });

  it('passes a valid attribution through to publicBook', async () => {
    await POST(makeEvent({ body: { ...VALID_BODY, attribution: ATTR } }));
    expect(mocks.publicBook).toHaveBeenCalledWith(
      'faces-sculptors',
      expect.objectContaining({ attribution: ATTR }),
    );
  });

  it('400s on an unknown key inside attribution', async () => {
    await expect(
      POST(makeEvent({ body: { ...VALID_BODY, attribution: { ...ATTR, ip: '1.2.3.4' } } })),
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.publicBook).not.toHaveBeenCalled();
  });

  it('still books without attribution', async () => {
    const res = await POST(makeEvent({}));
    expect(res.status).toBe(200);
    expect(mocks.publicBook).toHaveBeenCalledWith(
      'faces-sculptors',
      expect.objectContaining({ attribution: null }),
    );
  });
});

describe('Site booking access', () => {
  const org = '10000000-0000-4000-8000-000000000001';
  const key = 'a'.repeat(43);
  const eventTypeId = '30000000-0000-4000-8000-000000000001';
  const bookingRef = '40000000-0000-4000-8000-000000000001';
  const start = '2030-01-07T15:00:00.000Z';
  const end = '2030-01-07T16:00:00.000Z';
  const slots = [{ start, end }];
  const payload = { eventTypeId, bookingRef, start };

  function lookup(token?: string) {
    const url = new URL('https://hub.test/api/scheduling/public/consult/slots');
    url.search = new URLSearchParams({ eventTypeId, from: start, to: end }).toString();
    return GET({
      params: { slug: 'consult' },
      url,
      request: new Request(url, { headers: token ? { authorization: 'Bearer ' + token } : {} }),
    } as Parameters<typeof GET>[0]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.env.HUB_LEAD_INTAKE_ORG_ID = org;
    mocks.env.HUB_LEAD_INTAKE_KEY = key;
    mocks.checkRateLimit.mockReturnValue(true);
    mocks.publicSlots.mockResolvedValue(slots);
    mocks.siteSessionSlots.mockResolvedValue(slots);
    mocks.bookSiteSession.mockResolvedValue({ eventTypeId, startTime: new Date(start) });
  });

  it.each([
    { label: 'missing', token: undefined },
    { label: 'wrong', token: 'b'.repeat(43) },
  ])('keeps Site slot and booking behavior private with a $label key', async ({ token }) => {
    await expect((await lookup(token)).json()).resolves.toEqual({ slots });
    await expect(POST(makeEvent({ slug: 'consult', body: payload, token }))).rejects.toMatchObject({
      status: 400,
    });
    expect(mocks.publicSlots).toHaveBeenCalledOnce();
    expect(mocks.siteSessionSlots).not.toHaveBeenCalled();
    expect(mocks.bookSiteSession).not.toHaveBeenCalled();
    expect(mocks.publicBook).not.toHaveBeenCalled();
  });

  it('uses the configured organization for both routes with the matching key', async () => {
    await expect((await lookup(key)).json()).resolves.toEqual({ eventTypeId, slots });
    expect(mocks.siteSessionSlots).toHaveBeenCalledWith(
      'consult',
      org,
      eventTypeId,
      new Date(start),
      new Date(end),
    );
    const booked = await POST(makeEvent({ slug: 'consult', body: payload, token: key }));
    await expect(booked.json()).resolves.toEqual({ ok: true, eventTypeId, start });
    expect(mocks.bookSiteSession).toHaveBeenCalledWith(
      'consult',
      org,
      eventTypeId,
      bookingRef,
      start,
    );
  });
});

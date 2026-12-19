import { describe, it, expect } from 'vitest';
import { cursorAfterPage, hasAdsCursorProgress, parseResume, tickStatus } from './meta-sync-cursor';

describe('cursorAfterPage', () => {
  // 2026-09-13 incident: the last page of a window spent the slice budget, the
  // cursor kept the window but no next page, and the window restarted forever.
  it('ends the job when the terminal page used the whole slice budget', () => {
    expect(cursorAfterPage({ i: 0, targetCount: 1, currentWindow: '2026-06-15' })).toBeNull();
  });

  it('moves to the next window, never back to page one of the current one', () => {
    const next = cursorAfterPage({ i: 0, targetCount: 1, currentWindow: 'a', nextWindow: 'b' });
    expect(parseResume(next)).toEqual({ i: 0, cs: 'b', next: undefined, f: undefined });
  });

  it('keeps paging inside the window and strips credentials', () => {
    const next = cursorAfterPage({
      i: 0,
      targetCount: 1,
      currentWindow: 'a',
      nextPage: 'https://graph.facebook.com/x?after=1&access_token=t&appsecret_proof=p',
    });
    expect(parseResume(next)).toMatchObject({
      cs: 'a',
      next: 'https://graph.facebook.com/x?after=1',
    });
  });
});

describe('hasAdsCursorProgress', () => {
  const page = 'https://graph.facebook.com/v23.0/act_1/insights';
  const day = '2026-06-15';
  const nextDay = '2026-06-16';
  const atStart = JSON.stringify({ i: 0, cs: day });
  const onPage = JSON.stringify({ i: 0, cs: day, next: page + '?after=one' });
  const nextPage = JSON.stringify({ i: 0, cs: day, next: page + '?after=two' });

  it('recognizes the first continuation, a new page, a later window and the next account', () => {
    expect(hasAdsCursorProgress(null, onPage)).toBe(true);
    expect(hasAdsCursorProgress(atStart, onPage)).toBe(true);
    expect(hasAdsCursorProgress(onPage, nextPage)).toBe(true);
    expect(hasAdsCursorProgress(onPage, JSON.stringify({ i: 0, cs: nextDay }))).toBe(true);
    expect(hasAdsCursorProgress(onPage, JSON.stringify({ i: 1 }))).toBe(true);
  });

  it('does not count an earlier account or window, a dropped page or a retry marker as progress', () => {
    expect(hasAdsCursorProgress(JSON.stringify({ i: 1 }), nextPage)).toBe(false);
    expect(hasAdsCursorProgress(JSON.stringify({ i: 0, cs: nextDay }), nextPage)).toBe(false);
    expect(hasAdsCursorProgress(onPage, atStart)).toBe(false);
    expect(hasAdsCursorProgress(null, JSON.stringify({ i: 0 }))).toBe(false);
    expect(hasAdsCursorProgress(onPage, JSON.stringify({ i: 0, cs: nextDay, f: 1 }))).toBe(false);
    expect(hasAdsCursorProgress(JSON.stringify({ i: 0, cs: day, f: 1 }), nextPage)).toBe(true);
  });

  it.each([
    ['unrecognized serialization', 'opaque-cursor'],
    ['unknown resume fields', JSON.stringify({ i: 0, cs: day, token: 'one' })],
    ['missing account index', JSON.stringify({ cs: day, next: page + '?after=one' })],
    ['invalid account index', JSON.stringify({ i: -1, cs: day })],
    ['invalid window', JSON.stringify({ i: 0, cs: '2026-02-30' })],
    ['page outside a window', JSON.stringify({ i: 0, next: page + '?after=one' })],
    ['invalid URL', JSON.stringify({ i: 0, cs: day, next: 'not-a-url' })],
    ['missing page token', JSON.stringify({ i: 0, cs: day, next: page + '?limit=25' })],
    ['blank page token', JSON.stringify({ i: 0, cs: day, next: page + '?after=' })],
    [
      'non-Graph URL',
      JSON.stringify({ i: 0, cs: day, next: 'https://other.test/insights?after=one' }),
    ],
    [
      'non-HTTPS URL carrying the Graph origin',
      JSON.stringify({ i: 0, cs: day, next: 'blob:https://graph.facebook.com/insights?after=one' }),
    ],
  ])('refuses progress evidence with %s on either side', (_case, unknownCursor) => {
    expect(hasAdsCursorProgress(unknownCursor, nextPage)).toBe(false);
    expect(hasAdsCursorProgress(onPage, unknownCursor)).toBe(false);
  });
});

describe('tickStatus', () => {
  const result = { orgId: 'org', kind: 'ads' };
  const complete = { ...result, ok: true, outcome: 'succeeded' } as const;
  const fail = { ...result, ok: false, outcome: 'failed' } as const;

  it('is 200 when idle or when at least one job ran', () => {
    expect(tickStatus([], [])).toBe(200);
    expect(tickStatus([complete, fail], [])).toBe(200);
  });
  it('is 500 when every attempted job failed, ignoring lost claims', () => {
    expect(tickStatus([fail, { ...result, ok: false, outcome: 'skipped' }], [])).toBe(500);
  });
  it('is 503 when a stale kind did not advance', () => {
    expect(tickStatus([{ ...complete, kind: 'messages_tail' }], ['org:ads'])).toBe(503);
  });
  it('is 200 when the stale kind advanced', () => {
    expect(tickStatus([{ ...complete, outcome: 'advanced' }], ['org:ads'])).toBe(200);
  });
});

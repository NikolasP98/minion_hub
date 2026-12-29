import { describe, expect, it } from 'vitest';
import { isApprovedQaLoansInstall, QA_LOANS_RELEASE } from './qa-loans-release';

describe('local Loans pack admission', () => {
  const approved = {
    ...QA_LOANS_RELEASE,
    visibility: 'shown',
    approved_by: 'fixture-admin',
    approved_at: new Date('2026-12-29T00:00:00Z'),
    revoked_at: null,
  };

  it('serves an exact approved release while a later offer waits', () => {
    const waiting = { ...approved, offered: { version: '2', digest: 'new-offer' } };
    expect(isApprovedQaLoansInstall(waiting)).toBe(true);
  });

  it.each([
    ['no install', undefined],
    ['hidden', { ...approved, visibility: 'hidden' }],
    ['unapproved', { ...approved, approved_by: null }],
    ['missing timestamp', { ...approved, approved_at: null }],
    ['unsupported version', { ...approved, version: '2' }],
    ['different digest', { ...approved, digest: 'other' }],
    ['revoked', { ...approved, revoked_at: new Date('2026-12-29T01:00:00Z') }],
  ])('refuses %s', (_name, install) => {
    expect(isApprovedQaLoansInstall(install)).toBe(false);
  });
});

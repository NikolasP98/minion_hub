import { describe, expect, it } from 'vitest';
import { sessionUrl, vacuumTables } from './hub-db-slim';

describe('hub-db-slim target guard', () => {
  it('refuses a URL that does not match --target', () => {
    expect(() => sessionUrl('postgres://u:p@db.example.com:6543/postgres', 'other-ref')).toThrow(
      /does not match/,
    );
    expect(() => sessionUrl('postgres://u:p@db.example.com:6543/postgres', '')).toThrow();
  });
  it('matches only the host or the user, never another part of the URL', () => {
    // The target appears only in the password, the database name or part of the host.
    for (const raw of [
      'postgres://postgres.ref1:ref2@aws-1-x.pooler.supabase.com:6543/postgres',
      'postgres://postgres.ref1:p@aws-1-x.pooler.supabase.com:6543/ref2',
      'postgres://postgres:p@ref2.example.com:5432/postgres',
    ])
      expect(() => sessionUrl(raw, 'ref2')).toThrow(/does not match/);
    expect(
      sessionUrl('postgres://postgres.ref1:p@aws-1-x.pooler.supabase.com:6543/postgres', 'ref1')
        .username,
    ).toBe('postgres.ref1');
    expect(sessionUrl('postgres://postgres:p@db.ref1.supabase.co:5432/postgres', 'ref1').port).toBe(
      '5432',
    );
  });
  it('switches a Supabase pooler URL to its session port and leaves others alone', () => {
    expect(
      sessionUrl('postgres://postgres.ref1:p@aws-1-x.pooler.supabase.com:6543/postgres', 'ref1')
        .port,
    ).toBe('5432');
    expect(sessionUrl('postgres://postgres:p@127.0.0.1:54422/postgres', '127.0.0.1').port).toBe(
      '54422',
    );
  });
});

describe('hub-db-slim vacuum selection', () => {
  it('rewrites all three tables by default and skips knowledge_chunks on request', () => {
    expect(vacuumTables([])).toEqual([
      'job_effect_pages',
      'job_effect_batches',
      'knowledge_chunks',
    ]);
    expect(vacuumTables(['--skip-vacuum-knowledge-chunks'])).toEqual([
      'job_effect_pages',
      'job_effect_batches',
    ]);
  });
});

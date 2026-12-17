import { describe, expect, it } from 'vitest';
import { sessionUrl } from './hub-db-slim';

describe('hub-db-slim target guard', () => {
  it('refuses a URL that does not match --target', () => {
    expect(() => sessionUrl('postgres://u:p@db.example.com:6543/postgres', 'other-ref')).toThrow(
      /does not match/,
    );
    expect(() => sessionUrl('postgres://u:p@db.example.com:6543/postgres', '')).toThrow();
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

import { describe, expect, it, vi } from 'vitest';
import { assertLocalDbTargetOrOptIn, remoteDbTargetKeys } from './db-target';
import { LOCAL_DB_URL } from './backend';

// What a developer's .env.local holds today: a hosted pooler and project URL.
const PROD = {
  SUPABASE_DB_URL:
    'postgresql://postgres.ref:secret@aws-0-us-east-1.pooler.supabase.com:6543/postgres',
  PUBLIC_SUPABASE_URL: 'https://ref.supabase.co',
};
const LOCAL = {
  SUPABASE_DB_URL: LOCAL_DB_URL,
  PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54421',
  TURSO_DB_URL: 'file:./data/qa/minion_hub.db',
};

describe('db target guard (item 185)', () => {
  it('resolves the local seeded stack (the `.env.qa` values) to local', () => {
    expect(assertLocalDbTargetOrOptIn(LOCAL)).toBe('local');
    expect(
      remoteDbTargetKeys({ ...LOCAL, SUPABASE_DB_URL: 'postgres://u:p@localhost:5432/x' }),
    ).toEqual([]);
    expect(remoteDbTargetKeys({})).toEqual([]);
  });

  it('refuses a production env without the opt-in, naming dev:local and never printing the password', () => {
    let message = '';
    try {
      assertLocalDbTargetOrOptIn({ ...LOCAL, ...PROD });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('bun run dev:local');
    expect(message).toContain('HUB_DB_TARGET=prod');
    expect(message).toContain('SUPABASE_DB_URL=');
    expect(message).not.toContain('secret');
  });

  it('refuses a single remote key, an unparseable URL and a wrong opt-in value', () => {
    expect(() =>
      assertLocalDbTargetOrOptIn({ ...LOCAL, TURSO_DB_URL: 'libsql://x.turso.io' }),
    ).toThrow(/TURSO_DB_URL/);
    expect(() => assertLocalDbTargetOrOptIn({ SUPABASE_DB_URL: 'not a url' })).toThrow(/Refusing/);
    expect(() => assertLocalDbTargetOrOptIn({ ...PROD, HUB_DB_TARGET: 'production' })).toThrow(
      /Refusing/,
    );
  });

  it('allows production only with HUB_DB_TARGET=prod, and warns loudly', () => {
    const warn = vi.fn();
    expect(assertLocalDbTargetOrOptIn({ ...PROD, HUB_DB_TARGET: 'prod' }, warn)).toBe('prod');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('PRODUCTION');
    expect(warn.mock.calls[0][0]).not.toContain('secret');
  });

  it('vitest setup has already dropped a remote backend inherited by this test process', () => {
    expect(remoteDbTargetKeys(process.env)).toEqual([]);
  });
});

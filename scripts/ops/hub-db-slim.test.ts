import { describe, expect, it } from 'vitest';
import { parseArgs, sessionUrl, vacuumTables } from './hub-db-slim';

const REF = 'abcdefghijklmnopqrst';
const OTHER = 'zyxwvutsrqponmlkjihg';
const POOLER = 'aws-1-us-east-2.pooler.supabase.com';

describe('hub-db-slim target guard', () => {
  it('accepts a 20-character ref only when both host and user name that project', () => {
    expect(sessionUrl(`postgres://postgres.${REF}:p@${POOLER}:6543/postgres`, REF).username).toBe(
      `postgres.${REF}`,
    );
    expect(
      sessionUrl(`postgres://postgres:p@db.${REF}.supabase.co:5432/postgres`, REF).hostname,
    ).toBe(`db.${REF}.supabase.co`);
  });
  it('refuses a target that is not a project ref', () => {
    const direct = `postgres://postgres:p@db.${REF}.supabase.co:5432/postgres`;
    for (const target of [
      '',
      'postgres',
      POOLER,
      `db.${REF}.supabase.co`,
      'ref1',
      REF.toUpperCase(),
      `${REF}a`,
    ])
      expect(() => sessionUrl(direct, target)).toThrow(/does not match/);
  });
  it('refuses a URL whose host or user names a different project', () => {
    for (const raw of [
      // pooler host, user names another project
      `postgres://postgres.${OTHER}:p@${POOLER}:6543/postgres`,
      // pooler host, bare user
      `postgres://postgres:p@${POOLER}:6543/postgres`,
      // direct host of another project, even with the ref in the user
      `postgres://postgres.${REF}:p@db.${OTHER}.supabase.co:5432/postgres`,
      // the ref only in the password, the database name or part of the host
      `postgres://postgres.${OTHER}:${REF}@${POOLER}:6543/postgres`,
      `postgres://postgres.${OTHER}:p@${POOLER}:6543/${REF}`,
      `postgres://postgres:p@db.${REF}.supabase.co.evil.com:5432/postgres`,
      `postgres://postgres.${REF}:p@${REF}.example.com:5432/postgres`,
    ])
      expect(() => sessionUrl(raw, REF)).toThrow(/does not match/);
  });
  it('switches a Supabase pooler URL to its session port and leaves others alone', () => {
    expect(sessionUrl(`postgres://postgres.${REF}:p@${POOLER}:6543/postgres`, REF).port).toBe(
      '5432',
    );
    expect(sessionUrl('postgres://postgres:p@127.0.0.1:54422/postgres', '127.0.0.1').port).toBe(
      '54422',
    );
  });
  it('accepts a loopback target only for the same loopback host', () => {
    expect(() =>
      sessionUrl(`postgres://postgres.${REF}:p@${POOLER}:6543/postgres`, '127.0.0.1'),
    ).toThrow(/does not match/);
    expect(() => sessionUrl('postgres://postgres:p@127.0.0.1:54422/postgres', 'localhost')).toThrow(
      /does not match/,
    );
  });
});

describe('hub-db-slim arguments', () => {
  it('parses the known flags', () => {
    expect(parseArgs(['--target', REF])).toEqual({
      target: REF,
      apply: false,
      skipChunksVacuum: false,
    });
    expect(parseArgs(['--target', REF, '--dry-run'])).toEqual({
      target: REF,
      apply: false,
      skipChunksVacuum: false,
    });
    expect(parseArgs(['--apply', '--skip-vacuum-knowledge-chunks', '--target', REF])).toEqual({
      target: REF,
      apply: true,
      skipChunksVacuum: true,
    });
  });
  it('refuses unknown, misspelled or repeated flags and a missing target', () => {
    for (const argv of [
      ['--target', REF, '--apply', '--skip-vacuum-knowledge-chunk'],
      ['--target', REF, '--aply'],
      ['--target', REF, 'extra'],
      ['--target', REF, '--apply', '--apply'],
      ['--target', REF, '--target', OTHER],
      ['--target'],
      ['--target', '--apply'],
      ['--apply'],
      ['--target', REF, '--dry-run', '--apply'],
    ])
      expect(() => parseArgs(argv), argv.join(' ')).toThrow();
  });
});

describe('hub-db-slim vacuum selection', () => {
  it('rewrites all three tables by default and skips knowledge_chunks on request', () => {
    expect(vacuumTables(false)).toEqual([
      'job_effect_pages',
      'job_effect_batches',
      'knowledge_chunks',
    ]);
    expect(vacuumTables(true)).toEqual(['job_effect_pages', 'job_effect_batches']);
  });
});

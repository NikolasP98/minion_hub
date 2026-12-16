import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withRequestMemo } from '$server/db/request-memo';
import { clearVersionedReads, versionedRead } from './org-data-version';

const db = vi.hoisted(() => ({
  versions: new Map<string, Record<string, number>>(),
  reads: 0,
  fail: false,
}));
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (query: { queryChunks: unknown[] }) => {
      db.reads += 1;
      if (db.fail) throw Error('db down');
      const org = query.queryChunks.find((c) => typeof c === 'string') as string;
      return Object.entries(db.versions.get(org) ?? {}).map(([domain, version]) => ({
        domain,
        version: String(version),
      }));
    },
  }),
}));

const loader = (value: unknown) => vi.fn(async () => structuredClone(value));

beforeEach(() => {
  clearVersionedReads();
  db.versions.clear();
  db.reads = 0;
  db.fail = false;
});

describe('versionedRead', () => {
  it('loads once per version and again after the domain version moves', async () => {
    db.versions.set('org-a', { shell: 1 });
    const load = loader({ apps: ['clinic'] });
    expect(await versionedRead('org-a', ['shell'], 'apps', load)).toEqual({ apps: ['clinic'] });
    expect(await versionedRead('org-a', ['shell'], 'apps', load)).toEqual({ apps: ['clinic'] });
    expect(load).toHaveBeenCalledTimes(1);

    db.versions.set('org-a', { shell: 2 });
    await versionedRead('org-a', ['shell'], 'apps', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('ignores versions of domains the read does not name', async () => {
    db.versions.set('org-a', { shell: 1, catalog: 1 });
    const load = loader([1]);
    await versionedRead('org-a', ['shell'], 'apps', load);
    db.versions.set('org-a', { shell: 1, catalog: 9 });
    await versionedRead('org-a', ['shell'], 'apps', load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps two orgs apart under the same key', async () => {
    db.versions.set('org-a', { catalog: 1 });
    db.versions.set('org-b', { catalog: 1 });
    expect(await versionedRead('org-a', ['catalog'], 'sellables', loader(['a']))).toEqual(['a']);
    expect(await versionedRead('org-b', ['catalog'], 'sellables', loader(['b']))).toEqual(['b']);
    expect(await versionedRead('org-a', ['catalog'], 'sellables', loader(['x']))).toEqual(['a']);
  });

  it('hands out copies, so a caller mutating its result cannot change the stored one', async () => {
    const first = await versionedRead('org-a', ['shell'], 'nav', loader({ items: [1] }));
    (first as { items: number[] }).items.push(2);
    expect(await versionedRead('org-a', ['shell'], 'nav', loader({ items: [9] }))).toEqual({
      items: [1],
    });
  });

  it('falls back to a plain load, and stores nothing, when versions cannot be read', async () => {
    db.fail = true;
    const load = loader('live');
    expect(await versionedRead('org-a', ['shell'], 'apps', load)).toBe('live');
    db.fail = false;
    await versionedRead('org-a', ['shell'], 'apps', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not store a failed load', async () => {
    const load = vi.fn().mockRejectedValueOnce(Error('boom')).mockResolvedValue('ok');
    await expect(versionedRead('org-a', ['shell'], 'apps', load)).rejects.toThrow('boom');
    expect(await versionedRead('org-a', ['shell'], 'apps', load)).toBe('ok');
  });

  it('reads versions once per request, however many reads the request makes', async () => {
    await withRequestMemo(async () => {
      await versionedRead('org-a', ['shell'], 'apps', loader(1));
      await versionedRead('org-a', ['shell'], 'nav', loader(2));
      await versionedRead('org-a', ['catalog'], 'sellables', loader(3));
    });
    expect(db.reads).toBe(1);
  });
});

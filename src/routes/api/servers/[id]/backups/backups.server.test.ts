import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  config: vi.fn(),
  sshExec: vi.fn(),
  db: null as any,
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: h.spawn,
}));
vi.mock('$server/auth/authorize', () => ({ requireAdmin: () => {} }));
vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async () => ({ db: h.db, tenantId: 'org-1' }),
}));
vi.mock('$server/services/gateway.pg.service', () => ({
  resolveGatewayId: async (id: string) => (id.startsWith('server-') ? id : null),
}));
vi.mock('$server/services/provision.service', () => ({
  getProvisionConfig: h.config,
  sshExec: h.sshExec,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, run: (tx: unknown) => unknown) => run(h.db),
}));

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { backupConfigs, serverBackups } from '@minion-stack/db/pg';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { POST as run } from './run/+server';
import { POST as restore } from './restore/+server';
import { DELETE as remove } from './[snapshotId]/+server';

const client = new PGlite();
const db = drizzle(client);
h.db = db;
const START = Date.parse('2027-01-01T10:00:00.000Z');
const stored = '/backups/clinic/stored';

function create(table: PgTable) {
  const { name, columns } = getTableConfig(table);
  // Plain text instead of uuid, so the tests can use readable ids.
  const type = (sql: string) => (sql === 'uuid' ? 'text' : sql);
  const cols = columns.map(
    (c) => `"${c.name}" ${type(c.getSQLType())}${c.name.endsWith('_at') ? ' default now()' : ''}`,
  );
  return client.exec(`drop table if exists "${name}"; create table "${name}" (${cols.join(',')})`);
}
/** The next ssh child; it ends the way `end` says. */
function child(end: (proc: EventEmitter) => void) {
  h.spawn.mockImplementationOnce(() => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(() => proc.emit('close', null)),
    });
    setTimeout(() => end(proc));
    return proc;
  });
}
const event = (params: Record<string, string>, body?: unknown) =>
  ({
    locals: {},
    params: { id: 'server-1', ...params },
    request: new Request('http://hub.test', { method: 'POST', body: JSON.stringify(body ?? {}) }),
  }) as never;
const rows = () => db.select().from(serverBackups);
const outcomes = (text: string) =>
  [...text.matchAll(/event: done\ndata: (.*)\n/g)].map((match) => JSON.parse(match[1]));

beforeEach(async () => {
  vi.clearAllMocks();
  h.spawn.mockReset();
  await create(backupConfigs);
  await create(serverBackups);
  h.config.mockResolvedValue({ serverId: 'server-1', agentName: 'Clinic', sshHost: 'gw.invalid' });
  h.sshExec.mockResolvedValue({ ok: true, stdout: '2048' });
  await db.insert(backupConfigs).values({
    id: 'config-1',
    tenantId: 'org-1',
    backupHost: 'backup.invalid',
    backupUser: 'backup',
    backupPort: 22,
    backupBasePath: '/backups',
  } as never);
  await db.insert(serverBackups).values({
    id: 'stored-1',
    gatewayId: 'server-1',
    tenantId: 'org-1',
    snapshotPath: stored,
    timestamp: new Date(START - 1),
    status: 'complete',
  } as never);
});

describe('running a backup', () => {
  it('copies to, measures and records one and the same path', async () => {
    let clock = START;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock++);
    child((proc) => proc.emit('close', 0));
    const response = await run(event({}));
    await response.text();
    now.mockRestore();
    const saved = (await rows()).find((row) => row.id !== 'stored-1')!;
    expect(saved.status).toBe('complete');
    const copy = (h.spawn.mock.calls[0][1] as string[]).at(-1);
    expect(copy).toContain(`backup@backup.invalid:${saved.snapshotPath}/`);
    expect(copy).toContain(`--link-dest="${stored}"`);
    expect(h.sshExec.mock.calls[0][3]).toContain(saved.snapshotPath);
  });
});

describe('restoring a backup', () => {
  it.each([
    ['a clean exit', 'complete', (p: EventEmitter) => p.emit('close', 0)],
    ['a failed copy', 'failed', (p: EventEmitter) => p.emit('close', 23)],
    ['a stopped copy', 'failed', (p: EventEmitter) => p.emit('close', null)],
    ['a copy that never started', 'failed', (p: EventEmitter) => p.emit('error', new Error('x'))],
  ] as const)('%s ends with exactly one %s', async (_name, status, end) => {
    child(end);
    const response = await restore(event({}, { snapshotId: 'stored-1' }));
    expect(outcomes(await response.text())).toEqual([{ status }]);
  });
});

describe('deleting a backup', () => {
  const del = (params: Record<string, string> = {}) =>
    remove(event({ snapshotId: 'stored-1', ...params }));

  it('forgets the backup once its files are gone', async () => {
    expect((await del()).status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  describe('with the real command in a local shell instead of over ssh', () => {
    let folder: string;
    beforeEach(async () => {
      folder = mkdtempSync(join(tmpdir(), "backup it's "));
      await db.update(serverBackups).set({ snapshotPath: folder });
      await db.update(backupConfigs).set({ backupBasePath: tmpdir() });
      h.sshExec.mockImplementation(async (_host, _user, _port, command: string) => {
        const { status, stdout } = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
        return { ok: status === 0, stdout: stdout.trim() };
      });
    });
    afterEach(() => rmSync(folder, { recursive: true, force: true }));

    it.each(['complete', 'failed'] as const)(
      'deletes the folder of a %s backup first',
      async (status) => {
        await db.update(serverBackups).set({ status });
        expect((await del()).status).toBe(200);
        expect(existsSync(folder)).toBe(false);
        expect(await rows()).toEqual([]);
      },
    );

    it.each(['complete', 'running'] as const)(
      'keeps a %s backup without a folder',
      async (status) => {
        await db.update(serverBackups).set({ status });
        rmdirSync(folder);
        const response = await del();
        expect(response.status).toBe(409);
        expect((await response.json()).code).toBe('backup_folder_missing');
        expect(await rows()).toHaveLength(1);
      },
    );

    it('keeps a failed backup when the base folder is not there (disk not mounted)', async () => {
      rmdirSync(folder);
      await db.update(backupConfigs).set({ backupBasePath: folder });
      await db
        .update(serverBackups)
        .set({ status: 'failed', snapshotPath: join(folder, 'clinic', 'backup') });
      const response = await del();
      expect(response.status).toBe(502);
      expect((await response.json()).code).toBe('backup_delete_failed');
      expect(await rows()).toHaveLength(1);
    });

    // Root may open every folder, so the case does not exist for it.
    it.skipIf(process.getuid?.() === 0)(
      'keeps a failed backup in a folder the backup user may not open',
      async () => {
        const closed = mkdtempSync(join(tmpdir(), 'closed-'));
        const inside = join(closed, 'backup');
        mkdirSync(inside);
        await db.update(serverBackups).set({ status: 'failed', snapshotPath: inside });
        chmodSync(closed, 0o000);
        try {
          const response = await del();
          expect(response.status).toBe(502);
          expect((await response.json()).code).toBe('backup_delete_failed');
          expect(await rows()).toHaveLength(1);
        } finally {
          chmodSync(closed, 0o700);
        }
        expect(existsSync(inside)).toBe(true);
        rmSync(closed, { recursive: true });
      },
    );

    it('forgets a failed backup without a folder', async () => {
      await db.update(serverBackups).set({ status: 'failed' });
      rmdirSync(folder);
      expect((await del()).status).toBe(200);
      expect(await rows()).toEqual([]);
    });
  });

  it.each(['complete', 'running', 'failed'] as const)(
    'keeps a %s backup when the backup host cannot be reached',
    async (status) => {
      await db.update(serverBackups).set({ status });
      h.sshExec.mockResolvedValue({ ok: false, stdout: '' });
      const response = await del();
      expect(response.status).toBe(502);
      expect((await response.json()).code).toBe('backup_delete_failed');
      expect(await rows()).toHaveLength(1);
    },
  );

  it('keeps the backup when no backup host is configured', async () => {
    await db.update(backupConfigs).set({ backupHost: null });
    const response = await del();
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('backup_host_missing');
    expect(await rows()).toHaveLength(1);
  });

  it('does not find a backup of another server', async () => {
    expect((await del({ id: 'server-2' })).status).toBe(404);
    expect(h.sshExec).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(1);
  });
});

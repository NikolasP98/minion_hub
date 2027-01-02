import { eq, and, desc } from 'drizzle-orm';
import { backupConfigs, serverBackups } from '@minion-stack/db/pg';
import { newId } from '$server/db/utils';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { resolveGatewayId } from '$server/services/gateway.pg.service';
import type { ProvisionConfig } from './provision.service';
import { sshExec } from './provision.service';
import { spawn } from 'node:child_process';
import { buildRestoreCommand } from './backup-restore-command';
import { shQuote } from './remote-shell';

// ─── Types ──────────────────────────────────────────────────────────

export interface BackupConfig {
  id: string;
  backupHost: string | null;
  backupUser: string | null;
  backupPort: number | null;
  backupBasePath: string | null;
  schedule: string | null;
  retentionCount: number | null;
  enabled: boolean | null;
}

export interface Snapshot {
  id: string;
  serverId: string;
  snapshotPath: string;
  timestamp: Date;
  sizeBytes: number | null;
  status: string;
  createdAt: Date;
}

// ─── In-memory lock ─────────────────────────────────────────────────

const activeBackups = new Set<string>();

// ─── Backup Config CRUD ─────────────────────────────────────────────

export async function getBackupConfig(ctx: CoreCtx): Promise<BackupConfig | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(backupConfigs)
      .where(eq(backupConfigs.tenantId, ctx.tenantId));
    return row ?? null;
  });
}

export async function upsertBackupConfig(
  ctx: CoreCtx,
  input: Partial<Omit<BackupConfig, 'id'>>,
): Promise<string> {
  const existing = await getBackupConfig(ctx);

  if (existing) {
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (input.backupHost !== undefined) updates.backupHost = input.backupHost;
    if (input.backupUser !== undefined) updates.backupUser = input.backupUser;
    if (input.backupPort !== undefined) updates.backupPort = input.backupPort;
    if (input.backupBasePath !== undefined) updates.backupBasePath = input.backupBasePath;
    if (input.schedule !== undefined) updates.schedule = input.schedule;
    if (input.retentionCount !== undefined) updates.retentionCount = input.retentionCount;
    if (input.enabled !== undefined) updates.enabled = input.enabled;

    await withOrgCore(ctx, (tx) =>
      tx.update(backupConfigs).set(updates).where(eq(backupConfigs.id, existing.id)),
    );
    return existing.id;
  }

  const id = newId();
  await withOrgCore(ctx, (tx) =>
    tx.insert(backupConfigs).values({
      id,
      tenantId: ctx.tenantId,
      backupHost: input.backupHost ?? null,
      backupUser: input.backupUser ?? 'root',
      backupPort: input.backupPort ?? 22,
      backupBasePath: input.backupBasePath ?? '/mnt/agent-data/backups',
      schedule: input.schedule ?? null,
      retentionCount: input.retentionCount ?? 7,
      enabled: input.enabled ?? false,
    }),
  );
  return id;
}

// ─── Snapshot CRUD ──────────────────────────────────────────────────

/**
 * Lists snapshots for a server. `serverId` is the legacy Turso id; rows key on
 * gateway_id (resolved via resolveGatewayId). The returned Snapshot echoes the
 * caller's serverId (the frontend keys snapshots by serverId).
 */
export async function listSnapshots(ctx: CoreCtx, serverId: string): Promise<Snapshot[]> {
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) return [];
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(serverBackups)
      .where(and(eq(serverBackups.gatewayId, gatewayId), eq(serverBackups.tenantId, ctx.tenantId)))
      .orderBy(desc(serverBackups.timestamp)),
  );
  return rows.map((r) => ({
    id: r.id,
    serverId,
    snapshotPath: r.snapshotPath,
    timestamp: r.timestamp,
    sizeBytes: r.sizeBytes,
    status: r.status,
    createdAt: r.createdAt,
  }));
}

export async function createSnapshotRecord(
  ctx: CoreCtx,
  serverId: string,
  snapshotPath: string,
  timestamp: number,
): Promise<string> {
  const gatewayId = await resolveGatewayId(serverId);
  if (!gatewayId) throw new Error(`No gateway found for server ${serverId}`);
  const id = newId();
  await withOrgCore(ctx, (tx) =>
    tx.insert(serverBackups).values({
      id,
      gatewayId,
      tenantId: ctx.tenantId,
      snapshotPath,
      timestamp: new Date(timestamp),
      status: 'running',
    }),
  );
  return id;
}

export async function updateSnapshotStatus(
  ctx: CoreCtx,
  snapshotId: string,
  status: 'complete' | 'failed',
  sizeBytes?: number,
): Promise<void> {
  const updates: Record<string, unknown> = { status };
  if (sizeBytes !== undefined) updates.sizeBytes = sizeBytes;
  await withOrgCore(ctx, (tx) =>
    tx.update(serverBackups).set(updates).where(eq(serverBackups.id, snapshotId)),
  );
}

export async function deleteSnapshotRecord(ctx: CoreCtx, snapshotId: string): Promise<void> {
  await withOrgCore(ctx, (tx) => tx.delete(serverBackups).where(eq(serverBackups.id, snapshotId)));
}

// ─── Helper: derive minion user from provision config ───────────────

function getMinionUser(config: ProvisionConfig): string {
  return config.agentName
    ? `minion-${config.agentName.toLowerCase().replace(/\s+/g, '-')}`
    : 'minion';
}

// ─── Test backup host connectivity ──────────────────────────────────

export async function testBackupConnection(
  backupHost: string,
  backupUser: string,
  backupPort: number,
  backupBasePath: string,
): Promise<{ ok: boolean; message: string }> {
  const result = await sshExec(
    backupHost,
    backupUser,
    backupPort,
    `test -d "${backupBasePath}" && echo OK`,
  );
  if (result.ok && result.stdout.includes('OK')) {
    return { ok: true, message: `Connected. Path ${backupBasePath} exists.` };
  }
  return { ok: false, message: result.stdout || 'Connection failed or path does not exist.' };
}

// ─── Run Backup (SSE stream) ────────────────────────────────────────

export function runBackup(
  provisionConfig: ProvisionConfig,
  backupConfig: BackupConfig,
  latestSnapshotPath: string | null,
  /** The path recorded for this backup: written exactly here, never recomputed. */
  destPath: string,
  signal: AbortSignal,
): ReadableStream<string> {
  const serverId = provisionConfig.serverId;

  if (activeBackups.has(serverId)) {
    return new ReadableStream({
      start(controller) {
        controller.enqueue('ERROR: Backup already running for this server\n');
        controller.close();
      },
    });
  }

  activeBackups.add(serverId);

  const minionUser = getMinionUser(provisionConfig);
  const backupHost = backupConfig.backupHost!;
  const backupUser = backupConfig.backupUser ?? 'root';
  const backupPort = backupConfig.backupPort ?? 22;

  // Build the rsync command to run ON the gateway server
  let rsyncCmd = `rsync -az --stats`;
  if (latestSnapshotPath) {
    rsyncCmd += ` --link-dest="${latestSnapshotPath}"`;
  }
  if (backupPort !== 22) {
    rsyncCmd += ` -e "ssh -p ${backupPort}"`;
  }
  rsyncCmd += ` /home/${minionUser}/.minion/ ${backupUser}@${backupHost}:${destPath}/`;

  // SSH into gateway and run the rsync command
  const sshArgs = [
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'BatchMode=yes',
    '-p',
    String(provisionConfig.sshPort ?? 22),
    `${provisionConfig.sshUser ?? 'root'}@${provisionConfig.sshHost}`,
    rsyncCmd,
  ];

  return new ReadableStream<string>({
    start(controller) {
      const proc = spawn('ssh', sshArgs);

      const onAbort = () => proc.kill('SIGTERM');
      signal.addEventListener('abort', onAbort, { once: true });

      proc.stdout.on('data', (data: Buffer) => {
        try {
          controller.enqueue(data.toString());
        } catch {
          /* closed */
        }
      });
      proc.stderr.on('data', (data: Buffer) => {
        try {
          controller.enqueue(data.toString());
        } catch {
          /* closed */
        }
      });
      proc.on('close', (code) => {
        activeBackups.delete(serverId);
        signal.removeEventListener('abort', onAbort);
        try {
          controller.enqueue(`\n[Process exited with code ${code}]\n`);
          controller.close();
        } catch {
          /* closed */
        }
      });
      proc.on('error', (err) => {
        activeBackups.delete(serverId);
        signal.removeEventListener('abort', onAbort);
        try {
          controller.enqueue(`\nERROR: ${err.message}\n`);
          controller.close();
        } catch {
          /* closed */
        }
      });
    },
    cancel() {
      activeBackups.delete(serverId);
    },
  });
}

// ─── Run Restore (SSE stream) ───────────────────────────────────────

export function runRestore(
  provisionConfig: ProvisionConfig,
  backupConfig: BackupConfig,
  snapshotPath: string,
  signal: AbortSignal,
): ReadableStream<string> {
  const serverId = provisionConfig.serverId;

  if (activeBackups.has(serverId)) {
    return new ReadableStream({
      start(controller) {
        controller.enqueue('ERROR: Backup/restore already running for this server\n');
        controller.close();
      },
    });
  }

  activeBackups.add(serverId);

  // Validates and quotes every interpolated value; a bad value fails here, before ssh starts.
  let fullCmd: string;
  try {
    fullCmd = buildRestoreCommand({
      minionUser: getMinionUser(provisionConfig),
      backupUser: backupConfig.backupUser ?? 'root',
      backupHost: backupConfig.backupHost!,
      backupPort: backupConfig.backupPort ?? 22,
      basePath: backupConfig.backupBasePath ?? '/mnt/agent-data/backups',
      snapshotPath,
    });
  } catch (err) {
    activeBackups.delete(serverId);
    const msg = err instanceof Error ? err.message : 'invalid restore parameters';
    return new ReadableStream({
      start(controller) {
        controller.enqueue(`ERROR: Restore refused: ${msg}\n`);
        controller.close();
      },
    });
  }

  const sshArgs = [
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'BatchMode=yes',
    '-p',
    String(provisionConfig.sshPort ?? 22),
    `${provisionConfig.sshUser ?? 'root'}@${provisionConfig.sshHost}`,
    fullCmd,
  ];

  return new ReadableStream<string>({
    start(controller) {
      const proc = spawn('ssh', sshArgs);

      const onAbort = () => proc.kill('SIGTERM');
      signal.addEventListener('abort', onAbort, { once: true });

      proc.stdout.on('data', (data: Buffer) => {
        try {
          controller.enqueue(data.toString());
        } catch {
          /* closed */
        }
      });
      proc.stderr.on('data', (data: Buffer) => {
        try {
          controller.enqueue(data.toString());
        } catch {
          /* closed */
        }
      });
      proc.on('close', (code) => {
        activeBackups.delete(serverId);
        signal.removeEventListener('abort', onAbort);
        try {
          controller.enqueue(`\n[Process exited with code ${code}]\n`);
          controller.close();
        } catch {
          /* closed */
        }
      });
      proc.on('error', (err) => {
        activeBackups.delete(serverId);
        signal.removeEventListener('abort', onAbort);
        try {
          controller.enqueue(`\nERROR: ${err.message}\n`);
          controller.close();
        } catch {
          /* closed */
        }
      });
    },
    cancel() {
      activeBackups.delete(serverId);
    },
  });
}

// ─── Delete snapshot from backup host ───────────────────────────────

const FOLDER_MISSING = 'FOLDER_MISSING';

/**
 * Removing a folder that is not there succeeds, so look first: the files may be elsewhere.
 * `missing` only when the base folder is there and the host says this one does not exist. A disk
 * that is not mounted, or a folder the backup user may not open, is `failed`.
 */
export async function deleteRemoteSnapshot(
  backupConfig: BackupConfig,
  snapshotPath: string,
): Promise<'deleted' | 'missing' | 'failed'> {
  const path = shQuote(snapshotPath);
  const base = shQuote(backupConfig.backupBasePath ?? '/mnt/agent-data/backups');
  const result = await sshExec(
    backupConfig.backupHost!,
    backupConfig.backupUser ?? 'root',
    backupConfig.backupPort ?? 22,
    `if [ -d ${path} ]; then rm -rf ${path}; else [ -d ${base} ] && LC_ALL=C ls -d ${path} 2>&1 | grep -q 'No such file or directory' && echo ${FOLDER_MISSING}; exit 1; fi`,
  );
  if (result.ok) return 'deleted';
  return result.stdout === FOLDER_MISSING ? 'missing' : 'failed';
}

// ─── Get disk usage for snapshot ────────────────────────────────────

export async function getSnapshotSize(
  backupConfig: BackupConfig,
  snapshotPath: string,
): Promise<number | null> {
  const result = await sshExec(
    backupConfig.backupHost!,
    backupConfig.backupUser ?? 'root',
    backupConfig.backupPort ?? 22,
    `du -sb "${snapshotPath}" | cut -f1`,
  );
  if (result.ok) {
    const bytes = parseInt(result.stdout, 10);
    return isNaN(bytes) ? null : bytes;
  }
  return null;
}

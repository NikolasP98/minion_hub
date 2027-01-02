import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireAdmin } from '$server/auth/authorize';
import { requireCoreCtx } from '$server/auth/core-ctx';
import {
  getBackupConfig,
  deleteRemoteSnapshot,
  deleteSnapshotRecord,
  listSnapshots,
} from '$server/services/backup.service';

export const DELETE: RequestHandler = async ({ locals, params }) => {
  requireAdmin(locals);
  const ctx = await requireCoreCtx(locals);

  const snapshots = await listSnapshots(ctx, params.id!);
  const snapshot = snapshots.find((s) => s.id === params.snapshotId);

  if (!snapshot) {
    return json({ ok: false, error: 'Snapshot not found' }, { status: 404 });
  }

  const backupConfig = await getBackupConfig(ctx);
  if (!backupConfig?.backupHost) {
    return json(
      { ok: false, code: 'backup_host_missing', error: 'No backup destination configured' },
      { status: 400 },
    );
  }
  // The record is the only trace of the stored files: keep it until they are gone.
  const result = await deleteRemoteSnapshot(backupConfig, snapshot.snapshotPath);
  // A failed backup may never have made a folder, so there is nothing left to lose track of.
  if (result === 'missing' && snapshot.status !== 'failed') {
    return json(
      {
        ok: false,
        code: 'backup_folder_missing',
        error: 'The backup host has no folder for this backup.',
      },
      { status: 409 },
    );
  }
  if (result === 'failed') {
    return json(
      {
        ok: false,
        code: 'backup_delete_failed',
        error: 'The backup could not be deleted from the backup host.',
      },
      { status: 502 },
    );
  }

  await deleteSnapshotRecord(ctx, snapshot.id);
  return json({ ok: true });
};

import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireAdmin } from '$server/auth/authorize';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { getProvisionConfig } from '$server/services/provision.service';
import { getBackupConfig, listSnapshots, runRestore } from '$server/services/backup.service';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  requireAdmin(locals);
  const ctx = await requireCoreCtx(locals);

  // Never take a path from the client: a restore may only target a snapshot this Hub
  // recorded for this server (and org). The client names it by id, or by its recorded path.
  const body = await request.json().catch(() => null);
  const snapshotId = typeof body?.snapshotId === 'string' ? body.snapshotId : null;
  const requestedPath = typeof body?.snapshotPath === 'string' ? body.snapshotPath : null;
  if (!snapshotId && !requestedPath) {
    return json({ ok: false, error: 'snapshotId is required' }, { status: 400 });
  }

  const snapshots = await listSnapshots(ctx, params.id!);
  const snapshot = snapshots.find((s) =>
    snapshotId ? s.id === snapshotId : s.snapshotPath === requestedPath,
  );
  if (!snapshot) {
    return json({ ok: false, error: 'Snapshot not found for this server' }, { status: 404 });
  }
  if (snapshot.status !== 'complete') {
    return json({ ok: false, error: 'Only completed snapshots can be restored' }, { status: 409 });
  }
  const snapshotPath = snapshot.snapshotPath;

  const provisionConfig = await getProvisionConfig(ctx, params.id!);
  if (!provisionConfig?.sshHost) {
    return json({ ok: false, error: 'No SSH host configured for this server' }, { status: 400 });
  }

  const backupConfig = await getBackupConfig(ctx);
  if (!backupConfig?.backupHost) {
    return json(
      { ok: false, code: 'backup_host_missing', error: 'No backup destination configured' },
      { status: 400 },
    );
  }

  const controller = new AbortController();
  const stream = runRestore(provisionConfig, backupConfig, snapshotPath, controller.signal);

  const encoder = new TextEncoder();
  const sseStream = new ReadableStream({
    async start(sseController) {
      const reader = stream.getReader();
      let exitCode: number | null = null;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const exitMatch = value.match(/\[Process exited with code (\d+)\]/);
          if (exitMatch) exitCode = parseInt(exitMatch[1], 10);

          const lines = value.split('\n');
          for (const line of lines) {
            if (line.length > 0) {
              sseController.enqueue(
                encoder.encode(`data: ${JSON.stringify({ type: 'log', line })}\n\n`),
              );
            }
          }
        }
        // Anything but a clean exit (refused, not started, stopped) is a failed restore.
        const status = exitCode === 0 ? 'complete' : 'failed';
        sseController.enqueue(
          encoder.encode(`event: done\ndata: ${JSON.stringify({ status })}\n\n`),
        );
        sseController.close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        sseController.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: 'error', line: msg })}\n\n`),
        );
        sseController.close();
      }
    },
    cancel() {
      controller.abort();
    },
  });

  return new Response(sseStream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
};

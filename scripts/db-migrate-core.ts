import type postgres from 'postgres';

/** The existing Hub migration namespace. Kept identical for production and previews. */
export const HUB_MIGRATION_LOCK_KEY = 826744;

function ledgerIdentifier(schema: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid migration ledger schema');
  return `"${schema}"."hub_migrations"`;
}
/** How long one migration statement may wait for a table lock before the attempt gives up. */
export const MIGRATION_LOCK_TIMEOUT = '5s';
/** Attempts per file when a table lock is not granted in time (SQLSTATE 55P03). */
export const MIGRATION_LOCK_ATTEMPTS = 3;
const LOCK_NOT_AVAILABLE = '55P03';

/** Apply and record one migration atomically under the existing transaction advisory lock.
 * The CLI always uses public. Tests can supply only their already-guarded owned schema.
 * A statement waiting longer than `lockTimeout` for a table lock (for example an ALTER
 * queued behind a long reader, which would make every later query on that table queue
 * behind it) rolls the file back; it is retried, then the error is thrown. */
export async function applyHubMigration(
  connection: ReturnType<typeof postgres>,
  input: {
    version: string;
    body: string;
    ledgerSchema?: string;
    lockTimeout?: string;
    retryPauseMs?: number;
  },
): Promise<boolean> {
  const ledger = ledgerIdentifier(input.ledgerSchema ?? 'public');
  const lockTimeout = input.lockTimeout ?? MIGRATION_LOCK_TIMEOUT;
  for (let attempt = 1; ; attempt++) {
    try {
      return await connection.begin(async (tx) => {
        // Wait as long as needed for a concurrent build; only then bound table-lock waits.
        await tx`select pg_advisory_xact_lock(${HUB_MIGRATION_LOCK_KEY})`;
        await tx`select set_config('lock_timeout', ${lockTimeout}, true)`;
        const duplicate = await tx.unsafe(`select 1 from ${ledger} where version=$1`, [
          input.version,
        ]);
        if (duplicate.length > 0) return false;
        await tx.unsafe(input.body);
        await tx.unsafe(`insert into ${ledger}(version) values ($1)`, [input.version]);
        return true;
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== LOCK_NOT_AVAILABLE || attempt >= MIGRATION_LOCK_ATTEMPTS) throw err;
      console.warn(
        `db:migrate — ${input.version} waited ${lockTimeout} for a table lock ` +
          `(attempt ${attempt}/${MIGRATION_LOCK_ATTEMPTS}); retrying`,
      );
      await new Promise((resolve) => setTimeout(resolve, input.retryPauseMs ?? 2_000));
    }
  }
}

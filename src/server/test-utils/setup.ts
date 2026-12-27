/**
 * Vitest global setup — runs before every test file.
 *
 * Sets safe env defaults so that modules like db/client.ts and storage/blob.ts
 * don't accidentally connect to real services if imported without mocking.
 */
import { remoteDbTargetKeys } from '../../../scripts/qa/db-target';

// Tests never use a remote backend (item 185): drop one inherited from the shell
// or the `minion` CLI's env merge before the safe defaults below apply.
for (const key of remoteDbTargetKeys(process.env)) delete process.env[key];
process.env.TURSO_DB_URL ??= 'file::memory:';
process.env.TURSO_DB_AUTH_TOKEN ??= '';
process.env.B2_ENDPOINT ??= 'http://localhost:0';
process.env.B2_KEY_ID ??= 'test-key-id';
process.env.B2_APP_KEY ??= 'test-app-key';
process.env.B2_BUCKET_NAME ??= 'test-bucket';

import { configureCache, createBackend } from '@minion-stack/cache';

configureCache({ namespace: 'test', backend: createBackend({ backend: 'noop' }) });

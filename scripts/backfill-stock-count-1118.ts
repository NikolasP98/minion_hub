import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@minion-stack/db/pg';
import { createServer } from 'vite';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import type { registerHistoricalStockCount } from '../src/server/services/stock-count-backfill';

// Only the release owner runs this, after reviewing the dry-run result. A release never runs it automatically.
const { values } = parseArgs({
  options: {
    org: { type: 'string' },
    owner: { type: 'string' },
    entry: { type: 'string' },
    apply: { type: 'boolean' },
  },
  allowPositionals: false,
});
const org = z.uuid().parse(values.org);
const owner = z.uuid().parse(values.owner);
const entry = z.uuid().parse(values.entry);
const url = process.env.STOCK_CHECKPOINT_OPERATOR_DB_URL;
if (!url)
  throw new Error(
    'set STOCK_CHECKPOINT_OPERATOR_DB_URL explicitly to the reviewed session endpoint',
  );
const client = postgres(url, { prepare: false, max: 1 });
const vite = await createServer({
  server: { middlewareMode: true, watch: null },
  logLevel: 'error',
});
try {
  if (!values.apply)
    await client`set session characteristics as transaction isolation level repeatable read, read only`;
  const mod = (await vite.ssrLoadModule('/src/server/services/stock-count-backfill.ts')) as {
    registerHistoricalStockCount: typeof registerHistoricalStockCount;
  };
  const result = await mod.registerHistoricalStockCount(
    { tenantId: org, profileId: owner, db: drizzle(client, { schema }) },
    entry,
    values.apply ?? false,
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await Promise.all([client.end(), vite.close()]);
}

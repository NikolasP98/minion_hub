#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import postgres from 'postgres';

const sql = readFileSync(
  new URL('./house-rules/ledger-created-at-batch.sql', import.meta.url),
  'utf8',
);
const { values } = parseArgs({
  options: {
    after: { type: 'string' },
    through: { type: 'string' },
    'batch-size': { type: 'string', default: '250' },
  },
});

const MIN_ID = -(2n ** 63n);
const MAX_ID = 2n ** 63n - 1n;
const MAX_PAGE_SIZE = 2_500;

function ledgerId(value: string | undefined, label: string): bigint | null {
  if (value === undefined) return null;
  if (!/^-?[0-9]+$/.test(value)) throw new Error(`Invalid ${label}`);
  const id = BigInt(value);
  if (id < MIN_ID || id > MAX_ID) throw new Error(`Invalid ${label}`);
  return id;
}

type Batch = {
  last: string | null;
  examined: number;
  updated: number;
  blockers: { id: string; reason: 'entry_org_mismatch' | 'unfillable' }[];
};

async function main() {
  const batchSize = Number(values['batch-size']);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_PAGE_SIZE) {
    throw new Error(`--batch-size must be an integer between 1 and ${MAX_PAGE_SIZE}`);
  }
  const after = ledgerId(values.after, '--after');
  const requestedThrough = ledgerId(values.through, '--through');
  if (after !== null && requestedThrough === null) throw new Error('--after requires --through');
  const url = process.env.STOCK_LEDGER_BACKFILL_DB_URL?.trim();
  if (!url) throw new Error('Set STOCK_LEDGER_BACKFILL_DB_URL explicitly for this operation');

  const client = postgres(url, { max: 1, connect_timeout: 5, prepare: false });
  try {
    const result = await client.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '1s'`;
      await tx`SET LOCAL statement_timeout = '5s'`;
      const [actor] = await tx<{ allowed: boolean }[]>`
        SELECT rolsuper OR rolbypassrls AS allowed FROM pg_roles WHERE rolname = current_user
      `;
      if (!actor?.allowed) throw new Error('Backfill requires a role that bypasses FORCE RLS');
      const through =
        requestedThrough ??
        ledgerId(
          (
            await tx<{ high: string | null }[]>`SELECT max(id)::text AS high FROM public.stk_ledger`
          )[0]?.high ?? undefined,
          'ledger maximum',
        );
      const empty: Batch = { last: null, examined: 0, updated: 0, blockers: [] };
      const first = after === null ? MIN_ID : after + 1n;
      const batch =
        through === null || first > through
          ? empty
          : (await tx.unsafe<Batch[]>(sql, [first.toString(), through.toString(), batchSize]))[0];
      if (!batch) throw new Error('Backfill query did not return a batch result');
      return {
        ...batch,
        through: through?.toString() ?? null,
        complete:
          batch.blockers.length === 0 &&
          (batch.last === null ||
            BigInt(batch.last) >= (through ?? MAX_ID) ||
            batch.examined < batchSize),
      };
    });
    console.log(JSON.stringify(result));
    if (result.blockers.length > 0) process.exitCode = 2;
  } finally {
    await client.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

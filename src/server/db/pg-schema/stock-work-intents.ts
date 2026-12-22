import { sql } from 'drizzle-orm';
import { check, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Prospective domain intent; scheduling and leases remain owned by bg_jobs. */
export const stockWorkIntents = pgTable(
  'stock_work_intents',
  {
    orgId: text('org_id').notNull(),
    source: text('source').notNull(),
    sourceId: text('source_id').notNull(),
    revision: uuid('revision').notNull(),
    jobId: text('job_id').notNull(),
    payload: jsonb('payload').notNull(),
    state: text('state').notNull().default('pending'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.source, t.sourceId] }),
    check('stock_work_intents_source', sql`${t.source} in ('booking','pos')`),
    check(
      'stock_work_intents_state',
      sql`${t.state} in ('pending','settled','blocked','superseded')`,
    ),
    check('stock_work_intents_payload', sql`jsonb_typeof(${t.payload}) = 'object'`),
  ],
);

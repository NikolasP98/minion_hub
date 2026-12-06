import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** One row per org and installed app (spec 156). App keys are product catalog data. */
export const orgApps = pgTable(
  'org_apps',
  {
    // As with org_plans, SQL owns the FK to Supabase's organizations table.
    orgId: uuid('org_id').notNull(),
    app: text('app').notNull(),
    addedBy: uuid('added_by'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.app] })],
);

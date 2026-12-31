import {
  bigint,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/** P0a metadata only. SQL owns forced RLS, bounds, transitions and deferred receipt FKs.
 * No application consumer or organization adoption is registered by this module. */
export const orgPackageGraphs = pgTable('org_package_graphs', {
  orgId: uuid('org_id').primaryKey(),
  graphRevision: bigint('graph_revision', { mode: 'bigint' }).notNull().default(0n),
  executionGeneration: bigint('execution_generation', { mode: 'bigint' }).notNull().default(0n),
  metadataState: text('metadata_state').notNull().default('empty'),
  catalogSetRef: text('catalog_set_ref'),
  hostContracts: jsonb('host_contracts'),
  preparedReceiptId: uuid('prepared_receipt_id'),
  appliedReceiptId: uuid('applied_receipt_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export const orgPackageOperations = pgTable(
  'org_package_operations',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgPackageGraphs.orgId, { onDelete: 'restrict', onUpdate: 'restrict' }),
    action: text('action').notNull(),
    operationId: uuid('operation_id').notNull(),
    receiptId: uuid('receipt_id').notNull(),
    status: text('status').notNull(),
    inputHash: text('input_hash').notNull(),
    inputBinding: jsonb('input_binding').notNull(),
    actorProfileId: uuid('actor_profile_id').notNull(),
    servicePurpose: text('service_purpose'),
    expectedRevision: bigint('expected_revision', { mode: 'bigint' }).notNull(),
    expectedGeneration: bigint('expected_generation', { mode: 'bigint' }).notNull(),
    resultRevision: bigint('result_revision', { mode: 'bigint' }).notNull(),
    resultGeneration: bigint('result_generation', { mode: 'bigint' }).notNull(),
    catalogSetRef: text('catalog_set_ref').notNull(),
    hostContracts: jsonb('host_contracts').notNull(),
    policyEvidence: jsonb('policy_evidence').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    receipt: jsonb('receipt').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.action, t.operationId] }),
    unique().on(t.orgId, t.receiptId),
  ],
);

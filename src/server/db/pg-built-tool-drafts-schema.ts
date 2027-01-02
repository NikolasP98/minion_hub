import { builtTools } from '@minion-stack/db/pg';
import { jsonb, pgTable, text } from 'drizzle-orm/pg-core';

export type BuiltToolRow = typeof builtTools.$inferSelect;
export type BuiltToolContent = Pick<
  BuiltToolRow,
  | 'name'
  | 'description'
  | 'scriptCode'
  | 'scriptLang'
  | 'envVars'
  | 'validationRules'
  | 'executionConfig'
>;

export const builtToolDrafts = pgTable('built_tool_drafts', {
  toolId: text('tool_id')
    .primaryKey()
    .references(() => builtTools.id, { onDelete: 'cascade' }),
  revision: text('revision').notNull(),
  // Keep the revision after promotion so a stale editor cannot overwrite a newer draft.
  content: jsonb('content').$type<BuiltToolContent>(),
});

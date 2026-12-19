import { sql } from 'drizzle-orm';
import { flows } from './pg-schema/flows';

/** Every update of an existing flows row advances its shared write token. */
export function nextFlowWriteVersion(now = Date.now()) {
  return sql<number>`greatest(${flows.updatedAt} + 1, ${now})`;
}

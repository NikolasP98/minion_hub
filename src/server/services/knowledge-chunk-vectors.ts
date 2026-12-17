/**
 * Meta spec 206: the in-table copy of a knowledge chunk's vector (`knowledge_chunks.embedding`)
 * is redundant once the active Qdrant generation has indexed the chunk's current content. The
 * Qdrant worker's ack already clears it; this module states that rule once so readers that ask
 * "does this chunk still need a vector?" agree with it. Plain module, no `$server` imports.
 */
import { sql, type SQL } from 'drizzle-orm';

/** True when the active Qdrant-owned generation holds this chunk at its current content. */
export function qdrantIndexedNow(alias: string): SQL {
  const chunk = (column: string) => sql.raw(`${alias}.${column}`);
  // The app role cannot read brain_vector_generations; the definer function names it once per query.
  // coalesce: a never-indexed chunk (NULL hash) is "not indexed", never unknown.
  return sql`coalesce(${chunk('vector_indexed_hash')} = ${chunk('content_hash')} and
    ${chunk('vector_indexed_generation')} = (select public.brain_vector_app_qdrant_generation()), false)`;
}

/** True when the chunk has no vector anywhere: not in the table and not current in Qdrant. */
export function chunkNeedsVector(alias: string): SQL {
  return sql`(${sql.raw(`${alias}.embedding`)} is null and not ${qdrantIndexedNow(alias)})`;
}

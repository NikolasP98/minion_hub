-- One transaction and one page of ledger IDs. Lock only rows needing backfill.
-- Placeholders: first ID inclusive, last ID inclusive, max rows per batch.
WITH page AS MATERIALIZED (
  SELECT id FROM public.stk_ledger
  WHERE id >= $1::bigint AND id <= $2::bigint ORDER BY id LIMIT $3::integer
), inputs AS MATERIALIZED (
  SELECT l.id,
         e.id IS NOT NULL AND e.org_id IS DISTINCT FROM l.org_id AS mismatch,
         greatest(l.posted_at, e.created_at) AS estimate
  FROM page p
  JOIN public.stk_ledger l ON l.id = p.id
  LEFT JOIN public.stk_entries e ON e.id = l.entry_id
  WHERE l.created_at IS NULL
  FOR UPDATE OF l
), blockers AS MATERIALIZED (
  SELECT id, CASE WHEN mismatch THEN 'entry_org_mismatch' ELSE 'unfillable' END AS reason
  FROM inputs WHERE mismatch OR estimate IS NULL
), filled AS (
  UPDATE public.stk_ledger l SET created_at = i.estimate
  FROM inputs i
  WHERE l.id = i.id AND l.created_at IS NULL AND NOT EXISTS (SELECT 1 FROM blockers)
  RETURNING l.id
)
SELECT (SELECT max(id)::text FROM page) AS last,
       (SELECT count(*)::integer FROM page) AS examined,
       (SELECT count(*)::integer FROM filled) AS updated,
       coalesce((SELECT json_agg(json_build_object('id', id::text, 'reason', reason) ORDER BY id) FROM blockers), '[]') AS blockers;

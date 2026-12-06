-- Spec 138 H4 expansion only. Add a nullable column without rewriting old rows,
-- then set the default for omitted values on future inserts. now() is the
-- transaction start, not the exact insertion or commit time.
-- Keep the ACCESS EXCLUSIVE lock transaction free of data scans and updates.
-- Use the separately run, bounded scripts/backfill-stock-ledger-created-at.ts
-- after expansion. The column stays nullable until a later contract release.
alter table public.stk_ledger add column if not exists created_at timestamptz;
--> statement-breakpoint
alter table public.stk_ledger alter column created_at set default now();

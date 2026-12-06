# Stock ledger creation timestamp backfill

H4 expands `public.stk_ledger` with a nullable `created_at` and `DEFAULT now()`.
The default is the start of the inserting transaction. It is not the insert or
commit clock. The migration runs during the production build at owner-controlled
merge. It contains no historical changes.

After the expansion is released, an authorized operator may run the backfill
separately. Use an explicitly selected maintenance connection whose principal
can bypass FORCE RLS and update the ledger. It is not an application writer.
Check the deployed schema, effective permissions, current write activity and
ledger/entry integrity before scheduling the operation. Confirm the column is
nullable `timestamptz` with the expected default.

The script commits at most one page per invocation. It reads `stk_entries` and
updates only null `stk_ledger.created_at` values. Set
`STOCK_LEDGER_BACKFILL_DB_URL` explicitly using your approved secret source. Run
`bun scripts/backfill-stock-ledger-created-at.ts --batch-size 250` for the first
page. This command writes. If the approved preflight shows at most 2,500 rows,
the operator can use `--batch-size 2500` to cover that snapshot in one bounded
update instead. Keep the emitted `through` upper ID and each successful
`last` ID. Resume with the same bound using
`--after <last> --through <through>`. A connection or lock error does not advance
the cursor. An uncertain result can be retried from the same cursor because
non-null values are skipped. Each transaction sets a one-second lock wait and a
five-second statement timeout. Only rows needing a fill are locked.

If the page reports a mismatched organization or both sources missing, no
updates from that page commit. Stop, inspect the reported ledger IDs and
reconcile integrity through the approved repair path. Resume from the last
successful cursor. A missing entry can use a non-null `posted_at`; investigate
that missing linkage separately. Otherwise use the later of the same-org
entry's creation marker and `posted_at`. These are estimates, including for
future-dated historical records. The actual historical insert time is unknown.

When the run reports `complete`, reconcile remaining nulls across the full
ledger under the approved maintenance identity. The run is bounded by the
first page's maximum ID and cannot prove there were no concurrent explicit
NULL inserts or late transactions. Do not open the NOT NULL contract draft
before the expansion is released. Before contraction verify both deployed
runtimes and all writers, zero nulls, and an owner-reviewed rollout plan.

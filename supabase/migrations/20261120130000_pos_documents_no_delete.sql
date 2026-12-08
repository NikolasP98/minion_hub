-- Spec 138 H3. Sales documents are never deleted and stock ledger rows are final.
--
-- WHAT: the four named application/API roles must not DELETE or TRUNCATE these POS documents
-- or UPDATE, DELETE or TRUNCATE stk_ledger.
-- A mistaken document is voided/cancelled; a stock mistake is a compensating ledger row.
--
-- UPDATE stays on the three document tables for app_ledger: void and in-place payment
-- correction need it. app_ledger keeps SELECT+INSERT on stk_ledger.
-- TRUNCATE was granted to anon/authenticated/service_role by GRANT ALL; it is revoked too,
-- since a role that cannot delete must not be able to empty the table.
--
-- Not affected: foreign-key ON DELETE CASCADE actions run as the referencing table's owner.
--
-- NAMED EXCEPTION: an owner-requested sweep of test data runs as the table owner role, after a
-- snapshot, in one transaction, with stock balances rebuilt. This revoke does not block it.
--
-- Role names all exist in the QA baseline and production (granted in supabase/qa/baseline/schema.sql),
-- so no pg_roles guard is used, matching 20261003130000_pos_wallet_currency.sql.

REVOKE DELETE, TRUNCATE ON TABLE public.pos_tickets, public.pos_ticket_lines, public.pos_payments
  FROM PUBLIC, anon, authenticated, service_role, app_ledger;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.stk_ledger
  FROM PUBLIC, anon, authenticated, service_role, app_ledger;

-- A column grant can survive a table-level revoke. Remove direct column ACLs,
-- then reject any remaining effective grant rather than changing role memberships.
DO $$
DECLARE
  ledger_columns text;
  actor name;
  principal name;
  relation text;
BEGIN
  SELECT string_agg(format('%I', attname), ', ' ORDER BY attnum)
    INTO ledger_columns
    FROM pg_attribute
   WHERE attrelid = 'public.stk_ledger'::regclass AND attnum > 0 AND NOT attisdropped;
  EXECUTE format('REVOKE UPDATE (%s) ON TABLE public.stk_ledger FROM PUBLIC, anon, authenticated, service_role, app_ledger',
    ledger_columns);

  FOREACH actor IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_ledger']::name[] LOOP
    FOR principal IN SELECT rolname FROM pg_roles WHERE rolname = actor OR pg_has_role(actor, oid, 'MEMBER') LOOP
      FOREACH relation IN ARRAY ARRAY['public.pos_tickets', 'public.pos_ticket_lines', 'public.pos_payments', 'public.stk_ledger'] LOOP
        IF has_table_privilege(principal, relation, 'DELETE, TRUNCATE')
           OR (relation = 'public.stk_ledger' AND has_any_column_privilege(principal, relation, 'UPDATE')) THEN
          RAISE EXCEPTION '% retains forbidden privileges on % via %', actor, relation, principal;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

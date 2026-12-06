-- Read-only assertion after CI replays all migrations in the disposable database.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(format('%s.%s: %s', child.relname, c.conname, pg_get_constraintdef(c.oid)), '; ')
    INTO bad
    FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = child.relnamespace
   WHERE ns.nspname = 'public'
     AND child.relname IN (
       'pos_tickets', 'pos_ticket_lines', 'pos_payments', 'fin_invoices', 'stk_entries',
       'fin_purchases', 'stk_ledger'
     )
     AND c.contype = 'f' AND c.confdeltype = 'c'
     AND NOT (
       c.confrelid = 'public.pos_tickets'::regclass
       AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = c.conrelid AND attname = 'ticket_id')]
       AND c.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = c.confrelid AND attname = 'id')]
       AND (child.relname, c.conname) IN (
         ('pos_payments', 'pos_payments_ticket_id_fkey'),
         ('pos_ticket_lines', 'pos_ticket_lines_ticket_id_fkey')
       )
     );
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected CASCADE deleting protected documents: %', bad;
  END IF;
END $$;

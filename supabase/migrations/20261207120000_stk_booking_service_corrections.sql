-- Spec 149. Add booking receipts to the existing immutable operation namespace.
alter table public.stk_corrections
  drop constraint stk_corrections_kind_chk,
  drop constraint stk_corrections_source_type_chk,
  drop constraint stk_corrections_kind_matrix_chk,
  add constraint stk_corrections_kind_chk check (
    kind in ('sale_variant', 'sale_stock_repost', 'receipt_replace', 'product_mapping', 'receipt_chain', 'booking_service')),
  add constraint stk_corrections_source_type_chk check (
    source_type in ('pos_ticket_line', 'stock_receipt', 'fin_product', 'sched_booking')),
  add constraint stk_corrections_kind_matrix_chk check (
    (kind = 'product_mapping' and source_type = 'fin_product' and source_entry_id is null and replacement_entry_id is null)
    or (kind = 'sale_variant' and source_type = 'pos_ticket_line' and (source_entry_id is not null or replacement_entry_id is null))
    or (kind = 'sale_stock_repost' and source_type = 'pos_ticket_line' and source_entry_id is not null and replacement_entry_id is not null)
    or (kind in ('receipt_replace', 'receipt_chain') and source_type = 'stock_receipt' and source_entry_id is not null and replacement_entry_id is not null)
    or (kind = 'booking_service' and source_type = 'sched_booking'));

-- Keep the existing accrual conflict arbiter. When a corrected recipe reuses
-- an ingredient, the transaction archives the exact released row in the
-- immutable correction receipt before replacing the projected reservation.

-- Generic org default only. No tenant data or rollout setting is changed here.
alter table public.pos_settings
  add column service_correction_window_hours integer not null default 24,
  add constraint pos_settings_service_correction_window_check
    check (service_correction_window_hours between 1 and 8760);

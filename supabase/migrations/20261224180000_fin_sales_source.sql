-- Expand-only (meta spec 219): from which month on the sales of the result come from the till.
-- The running hub does not read it. Undo: revert the code; the column can stay unused.
alter table public.fin_settings add column sales_source jsonb
  check (sales_source is null or jsonb_typeof(sales_source) = 'array');
comment on column public.fin_settings.sales_source is
  'Source of the sales in the result [{from:"YYYY-MM",source:"till"|"invoices",taxRate?}]; null means invoices for every month.';

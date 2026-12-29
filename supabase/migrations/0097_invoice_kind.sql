-- 0097_invoice_kind.sql
-- Distinguish full invoices from lightweight receipts. Both store the file +
-- vendor/date/total; receipts skip line-item review and apply inventory on save.
-- Idempotent + backfill so existing rows keep current behavior.

do $$ begin
  if not exists (select 1 from pg_type where typname = 'invoice_kind_t') then
    create type invoice_kind_t as enum ('invoice', 'receipt');
  end if;
end $$;

alter table public.invoices
  add column if not exists kind invoice_kind_t not null default 'invoice';

comment on column public.invoices.kind is
  'invoice = full reviewable record; receipt = lightweight expense record that also applies inventory on save.';

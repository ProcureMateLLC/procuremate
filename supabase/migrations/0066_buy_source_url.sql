-- supabase/migrations/0066_buy_source_url.sql
-- Add source_url to recommendations so the buy agent can store a direct
-- product page link returned by Claude during price research.
alter table public.recommendations
  add column if not exists source_url text

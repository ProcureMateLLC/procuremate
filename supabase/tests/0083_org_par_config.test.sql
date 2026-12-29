\i supabase/tests/setup.sql
begin;
select plan(2);

-- ---------------------------------------------------------------------------
-- Location System v2 — Stage 9: org par config columns. Onboarding writes them
-- directly; the never-wired set_org_par_config RPC was dropped in
-- 20261101141100.
-- ---------------------------------------------------------------------------

select has_column('organizations', 'operation_unit', 'operation_unit column present');
select has_column('organizations', 'daily_volume', 'daily_volume column present');

select * from finish();
rollback;

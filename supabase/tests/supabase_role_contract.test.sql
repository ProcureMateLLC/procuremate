\i supabase/tests/setup.sql
begin;
select plan(7);

-- A bare CI database must model Supabase's server role without giving that
-- bypass to browser callers. Exercise RLS itself, not just role metadata.
create table public.test_role_rls_probe (id integer primary key);
alter table public.test_role_rls_probe enable row level security;
grant select, insert on public.test_role_rls_probe to anon, authenticated, service_role;
insert into public.test_role_rls_probe values (1), (2);

set local role anon;
select is((select count(*) from public.test_role_rls_probe), 0::bigint,
  'anonymous callers cannot read rows without an RLS policy');
select throws_ok($$insert into public.test_role_rls_probe values (3)$$, '42501', null,
  'anonymous callers cannot write rows without an RLS policy');
reset role;

set local role authenticated;
select is((select count(*) from public.test_role_rls_probe), 0::bigint,
  'authenticated callers cannot read rows without an RLS policy');
select throws_ok($$insert into public.test_role_rls_probe values (3)$$, '42501', null,
  'authenticated callers cannot write rows without an RLS policy');
reset role;

set local role service_role;
select is((select count(*) from public.test_role_rls_probe), 2::bigint,
  'trusted service callers can read rows without a user RLS policy');
select lives_ok($$insert into public.test_role_rls_probe values (3)$$,
  'trusted service callers can write rows without a user RLS policy');
select is((select count(*) from public.test_role_rls_probe), 3::bigint,
  'the service write is visible');
reset role;

select * from finish();
rollback;

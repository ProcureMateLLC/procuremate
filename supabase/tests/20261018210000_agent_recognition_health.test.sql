\i supabase/tests/setup.sql
begin;
select plan(11);

-- Privilege boundary: org members read, only the service role writes.
select has_table('public', 'agent_health', 'Helper heartbeat health has a table');
select table_privs_are(
  'public', 'agent_health', 'anon', array[]::name[],
  'anon has no access to Helper health'
);
select table_privs_are(
  'public', 'agent_health', 'authenticated', array['SELECT'],
  'org members can read Helper health but never write it'
);
select table_privs_are(
  'public', 'agent_health', 'service_role', array['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  'the heartbeat route writes Helper health with the service role'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.agent_health'::regclass),
  'Helper health enforces RLS'
);

-- Fixtures: two tenants, one Helper each, one health row each.
create temp table fx as
select a.org_id as org_a, a.user_id as user_a, b.org_id as org_b
from test_make_org('HealthA') a, test_make_org('HealthB') b;
insert into public.agents (id, organization_id, status)
select '11111111-1111-4111-8111-111111111111'::uuid, org_a, 'online' from fx
union all
select '22222222-2222-4222-8222-222222222222'::uuid, org_b, 'online' from fx;
insert into public.agent_health (agent_id, organization_id, reported_at, recognition_ready, recognition_fault)
select '11111111-1111-4111-8111-111111111111'::uuid, org_a, now(), false, 'Camera recognition is paused.' from fx
union all
select '22222222-2222-4222-8222-222222222222'::uuid, org_b, now(), true, null::text from fx;

-- Shape guards.
select throws_ok(
  $$ update public.agent_health set recognition_fault = 'stale' , recognition_ready = true
     where agent_id = '11111111-1111-4111-8111-111111111111' $$,
  '23514', null,
  'a reading Helper carries no fault'
);
select throws_ok(
  $$ update public.agent_health set recognition_fault = repeat('x', 301)
     where agent_id = '11111111-1111-4111-8111-111111111111' $$,
  '23514', null,
  'a fault is bounded like the heartbeat field'
);
select throws_ok(
  $$ update public.agent_health set parked_results = '[1]'::jsonb
     where agent_id = '11111111-1111-4111-8111-111111111111' $$,
  '23514', null,
  'parked results are a code-to-count object'
);

-- Tenant isolation on real rows.
select test_set_auth_uid((select user_a from fx));
select results_eq(
  $$ select agent_id::text from public.agent_health order by agent_id $$,
  $$ values ('11111111-1111-4111-8111-111111111111'::text) $$,
  'an org member sees only their own Helper''s health'
);
select throws_ok(
  $$ update public.agent_health set recognition_ready = true, recognition_fault = null $$,
  '42501', null,
  'an org member cannot rewrite what a Helper reported'
);
select throws_ok(
  $$ delete from public.agent_health $$,
  '42501', null,
  'an org member cannot delete Helper health'
);

select * from finish();
rollback;

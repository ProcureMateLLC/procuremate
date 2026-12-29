-- WS8-H6: the fleet credential may read only the preflight's three columns.
-- Deliberately test grants with transaction_read_only off: defaults are not ACLs.
-- CI proves only the repository-defined privilege surface. Run the production
-- checks in docs/runbooks/fleet-preflight-read-only.md section 2 before LOGIN.
\i supabase/tests/setup.sql
begin;
select no_plan();

select has_role('pm_fleet_preflight', 'the dedicated fleet role exists');
select ok(
  (select not rolcanlogin and not rolinherit and not rolsuper
    and not rolcreatedb and not rolcreaterole and not rolreplication
    and not rolbypassrls and rolconnlimit = 2
   from pg_roles where rolname = 'pm_fleet_preflight'),
  'the migration leaves a NOLOGIN, unprivileged role with two connections'
);
select ok(
  (select rolconfig @> array[
    'statement_timeout=30s', 'lock_timeout=5s',
    'idle_in_transaction_session_timeout=30s',
    'default_transaction_read_only=on', 'search_path=pg_catalog, public'
  ] from pg_roles where rolname = 'pm_fleet_preflight'),
  'the role has bounded timeouts, a read-only default and a fixed search path'
);
select is(
  (select count(*)::int from pg_auth_members
   where member = 'pm_fleet_preflight'::regrole),
  0, 'the role has no membership in another role'
);
select is(
  (select count(*)::int from pg_roles r
   where r.rolname in ('authenticator', 'anon', 'authenticated', 'service_role')
     and pg_has_role(r.oid, 'pm_fleet_preflight', 'MEMBER')),
  0, 'API roles have no direct or indirect membership in the fleet role'
);
select is(
  (select count(*)::int from pg_roles r
   where not r.rolsuper and r.oid <> 'pm_fleet_preflight'::regrole
     and (pg_has_role(r.oid, 'pm_fleet_preflight', 'USAGE')
       or pg_has_role(r.oid, 'pm_fleet_preflight', 'SET'))),
  0, 'no other non-superuser can inherit or SET ROLE to the fleet role'
);
select ok(has_database_privilege('pm_fleet_preflight', 'postgres', 'CONNECT'),
  'the role can connect once an operator separately enables login');
select ok(has_schema_privilege('pm_fleet_preflight', 'public', 'USAGE'),
  'the role can resolve public.agents');
select ok(not has_schema_privilege('pm_fleet_preflight', 'public', 'CREATE'),
  'the role cannot create application objects');
select ok((select relrowsecurity from pg_class where oid = 'public.agents'::regclass),
  'agents remains protected by RLS');
select results_eq(
  $$select polcmd::text, polpermissive, polroles
    from pg_policy where polrelid = 'public.agents'::regclass
      and polname = 'agents_fleet_preflight_read'$$,
  $$select 'r'::text, true, array['pm_fleet_preflight'::regrole::oid]$$,
  'the new policy is SELECT-only and applies only to the fleet role'
);
select is(
  (select array_agg(a.attname::text order by a.attname) from pg_attribute a
   where a.attrelid = 'public.agents'::regclass and a.attnum > 0
     and not a.attisdropped
     and has_column_privilege('pm_fleet_preflight', a.attrelid, a.attnum, 'SELECT')),
  array['agent_version', 'last_heartbeat_at', 'status'],
  'exactly the three preflight columns are readable'
);
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname not in ('pg_catalog', 'information_schema')
     and n.nspname !~ '^pg_' and c.relkind in ('r', 'p', 'v', 'm', 'f')
     -- pgTAP installs two PUBLIC-readable metadata views, only in test DBs.
     and not exists (
       select 1 from pg_depend d join pg_extension e on e.oid = d.refobjid
       where d.classid = 'pg_class'::regclass and d.objid = c.oid
         and d.refclassid = 'pg_extension'::regclass and d.deptype = 'e'
         and e.extname = 'pgtap'
     )
     and has_schema_privilege('pm_fleet_preflight', n.oid, 'USAGE')
     and has_table_privilege('pm_fleet_preflight', c.oid,
       'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')),
  0, 'no application table has a broad table-level grant'
);
select is(
  (select count(*)::int
   from pg_attribute a join pg_class c on c.oid = a.attrelid
   join pg_namespace n on n.oid = c.relnamespace
   where n.nspname not in ('pg_catalog', 'information_schema')
     and n.nspname !~ '^pg_' and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and not exists (
       select 1 from pg_depend d join pg_extension e on e.oid = d.refobjid
       where d.classid = 'pg_class'::regclass and d.objid = c.oid
         and d.refclassid = 'pg_extension'::regclass and d.deptype = 'e'
         and e.extname = 'pgtap'
     )
     and a.attnum > 0 and not a.attisdropped
     and has_schema_privilege('pm_fleet_preflight', n.oid, 'USAGE')
     and (c.oid <> 'public.agents'::regclass
       or a.attname not in ('agent_version', 'last_heartbeat_at', 'status'))
     and has_column_privilege('pm_fleet_preflight', c.oid, a.attnum,
       'SELECT,INSERT,UPDATE,REFERENCES')),
  0, 'no other application column is accessible, including through PUBLIC'
);
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')
     and n.nspname !~ '^pg_'
     and has_schema_privilege('pm_fleet_preflight', n.oid, 'USAGE')
     and has_function_privilege('pm_fleet_preflight', p.oid, 'EXECUTE')),
  0, 'no application SECURITY DEFINER function is reachable'
);

do $$
declare v_a uuid; v_a_user uuid; v_b uuid; v_b_user uuid;
begin
  select org_id, user_id into v_a, v_a_user from test_make_org('fleet_a');
  select org_id, user_id into v_b, v_b_user from test_make_org('fleet_b');
  perform set_config('test.fleet_a_user', v_a_user::text, true);
  perform set_config('test.fleet_b_user', v_b_user::text, true);
  insert into public.agents (organization_id, status, agent_version, last_heartbeat_at)
  values
    (v_a, 'online', '0.3.18', now() - interval '1 minute'),
    (v_b, 'offline', '0.3.17', now() - interval '29 days'),
    (v_b, 'online', null, now() - interval '1 day'),
    (v_a, 'unpaired', 'unpaired', now() - interval '1 minute'),
    (v_a, 'revoked', 'revoked', now() - interval '1 minute'),
    (v_a, 'online', 'stale', now() - interval '31 days'),
    (v_a, 'online', 'boundary', now() - interval '30 days'),
    (v_b, 'offline', 'no-heartbeat', null);
end $$;

set local transaction_read_only = off;
set local role pm_fleet_preflight;
select results_eq(
  $$select agent_version, status from public.agents order by agent_version nulls last$$,
  $$values ('0.3.17'::text, 'offline'::text), ('0.3.18', 'online'), (null, 'online')$$,
  'RLS exposes recent online/offline rows across both organizations, including unknown versions'
);
select results_eq(
  $$select coalesce(agent_version, ''), extract(epoch from last_heartbeat_at)::bigint
    from public.agents
    where status in ('online', 'offline')
      and last_heartbeat_at > now() - interval '30 days'
    order by coalesce(agent_version, '')$$,
  $$values
    (''::text, extract(epoch from now() - interval '1 day')::bigint),
    ('0.3.17', extract(epoch from now() - interval '29 days')::bigint),
    ('0.3.18', extract(epoch from now() - interval '1 minute')::bigint)$$,
  'the exact preflight projection works while revoked, unpaired, stale and boundary rows stay hidden'
);
select is((select count(*)::int from public.agents), 3,
  'omitting the workflow WHERE clause cannot bypass the RLS time/status filter');
select throws_ok('select id from public.agents', '42501', null,
  'agent identifiers cannot be read');
select throws_ok('select organization_id from public.agents', '42501', null,
  'tenant identifiers cannot be read');
select throws_ok('select token_hash from public.agents', '42501', null,
  'token hashes cannot be read');
select throws_ok('select * from public.agents', '42501', null,
  'SELECT star cannot expand the allowed projection');
select throws_ok('select agent_version from public.agents where organization_id is not null',
  '42501', null, 'forbidden columns cannot be used as a filter either');
select throws_ok('insert into public.agents (status) values (''online'')', '42501', null,
  'INSERT is denied even with read-only mode disabled');
select throws_ok('update public.agents set status = ''offline''', '42501', null,
  'UPDATE of an otherwise readable column is denied');
select throws_ok('delete from public.agents', '42501', null, 'DELETE is denied');
select throws_ok('truncate public.agents', '42501', null, 'TRUNCATE is denied');
select throws_ok('select id from public.organizations', '42501', null,
  'organization rows are inaccessible');
select throws_ok('select id from public.cameras', '42501', null,
  'camera rows are inaccessible');
select throws_ok('select id from public.inventory_items', '42501', null,
  'inventory rows are inaccessible');
select throws_ok('select public.test_make_org(''fleet_forbidden_write'')', '42501', null,
  'an invoker function cannot bypass denied application writes');

reset role;
select test_set_auth_uid(current_setting('test.fleet_a_user')::uuid);
select is((select count(*)::int from public.agents), 5,
  'authenticated tenant A still sees its own rows, including stale and revoked Helpers');
select is((select count(*)::int from public.agents where agent_version = '0.3.17'), 0,
  'the fleet policy does not expose tenant B to tenant A');
reset role;
select test_set_auth_uid(current_setting('test.fleet_b_user')::uuid);
select is((select count(*)::int from public.agents), 3,
  'authenticated tenant B still sees only its own Helpers');
select is((select count(*)::int from public.agents where agent_version = '0.3.18'), 0,
  'the fleet policy does not expose tenant A to tenant B');
reset role;
set local role anon;
select is((select count(*)::int from public.agents), 0,
  'anonymous callers gain no fleet visibility');
reset role;

select * from finish();
rollback;

-- WS12-T12: the weekly camera scorecard is service-role only, runs exactly the
-- documented queries and never returns a text value outside their allowlists.
\i supabase/tests/setup.sql
begin;
select no_plan();

select has_table('public', 'camera_scorecard_runs', 'scorecard history exists');
select has_function('public', 'camera_scorecard',
  array['text', 'uuid', 'timestamp with time zone', 'timestamp with time zone'], 'one scorecard runner');
select is((select relrowsecurity from pg_class where oid = 'public.camera_scorecard_runs'::regclass),
  true, 'RLS is enabled');
select is((select count(*)::int from pg_policy where polrelid = 'public.camera_scorecard_runs'::regclass),
  0, 'no policy opens it to members');
select table_privs_are('public', 'camera_scorecard_runs', 'anon', array[]::text[], 'anon holds no privilege');
select table_privs_are('public', 'camera_scorecard_runs', 'authenticated', array[]::text[],
  'members hold no privilege');
select table_privs_are('public', 'camera_scorecard_runs', 'service_role',
  array['SELECT', 'INSERT', 'DELETE'], 'service role records, reads and prunes; runs are never updated');
select function_privs_are('public', 'camera_scorecard',
  array['text', 'uuid', 'timestamp with time zone', 'timestamp with time zone'], role, privs,
  'camera_scorecard execute for ' || role)
from (values ('anon', array[]::name[]), ('authenticated', array[]::name[]),
             ('service_role', array['EXECUTE']::name[])) as grants(role, privs);

do $$
declare
  o uuid; u uuid; l uuid; r uuid; a uuid; c uuid; c2 uuid; item uuid; product uuid;
  approved uuid := gen_random_uuid(); original_change uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into o, u from test_make_camera_org('camera_scorecard_runs');
  insert into locations(organization_id, name) values(o, 'Building') returning id into l;
  insert into rooms(organization_id, location_id, name) values(o, l, 'Pantry') returning id into r;
  insert into agents(organization_id, name, token_hash, status)
    values(o, 'Desktop', 'scorecard-runs-test-token', 'online') returning id into a;
  insert into cameras(organization_id, label, connection_type, status, agent_ref, room_id,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by)
    values(o, 'Pantry', 'rtsp', 'active', a, r, false, now(), u) returning id into c;
  insert into cameras(organization_id, label, connection_type, status)
    values(o, 'Spare', 'rtsp', 'paused') returning id into c2;
  insert into canonical_items(canonical_name, vertical, category, unit_of_measure)
    values('Acme Scorecard Water', 'other', 'supplies', 'bottle') returning id into product;
  insert into inventory_items(organization_id, room_id, canonical_item_id, display_name,
    quantity_on_hand, unit)
    values(o, r, product, 'Acme Scorecard Water', 10, 'bottle') returning id into item;
  insert into inference_results(id, organization_id, camera_id, agent_ref, source_room_id,
    captured_at, status, reviewed_by, reviewed_at, summary) values
    (approved, o, c, a, r, now() - interval '1 hour', 'approved', u, now(),
      '{"contract":"semantic-v1","event_type":"product_change","catalog_selection":{"status":"matched"}}'),
    (gen_random_uuid(), o, c, a, r, now() - interval '1 hour' + interval '1 second', 'needs_review',
      null, null, '{"contract":"semantic-v1","event_type":"product_change","catalog_selection":{"status":"matched"}}'),
    -- Text that is not on any allowlist must come back as 'other', never as itself.
    (gen_random_uuid(), o, c, a, r, now() - interval '2 hours', 'needs_review', null, null,
      '{"contract":"secret text","event_type":"secret text","review_reason":"secret text","catalog_selection":{"status":"secret text"},"catalog_suggestion":{"reason":"secret text"}}');
  insert into inventory_changes(organization_id, inventory_item_id, inference_result_id,
    source, quantity_delta, created_by)
    values(o, item, approved, 'camera', -1, u) returning id into original_change;
  insert into org_item_aliases(organization_id, canonical_item_id, alias, source, created_by, created_at)
    values(o, product, 'Acme Water', 'camera_review', u, now());
  insert into ai_call_log(organization_id, model, provider, kind, cost_micros, funded_by, occurred_at)
    values(o, 'gemini-test', 'gemini', 'vision', 1000, 'included', now());
  perform set_config('test.scorecard.org', o::text, true);
  perform set_config('test.scorecard.owner', u::text, true);
end $$;

set local role service_role;

-- The answer names the migration whose SQL produced the rows.
select is(
  (select array_agg(k order by k) from jsonb_object_keys(
    public.camera_scorecard('S5', null, now() - interval '1 day', now() + interval '1 day')) k),
  array['rows', 'sql_version'], 'the scorecard answers its rows and their sql_version');
select matches(
  public.camera_scorecard('S5', null, now() - interval '1 day', now() + interval '1 day')
    ->> 'sql_version',
  '^[0-9]{14}_[a-z0-9_]+$', 'sql_version is a migration name');

-- Each query returns exactly its documented columns.
select is(
  (select array_agg(k order by k) from jsonb_object_keys(
    public.camera_scorecard(id, current_setting('test.scorecard.org')::uuid,
      now() - interval '1 day', now() + interval '1 day') -> 'rows' -> 0) k),
  (select array_agg(x order by x) from unnest(columns) x),
  id || ' returns its documented columns')
from (values
  ('S0', array['room_id', 'cameras', 'active', 'paused', 'offline', 'discovered',
    'cards_held_for_more_than_one_camera']),
  ('S1', array['state', 'wait', 'cards']),
  ('S2', array['contract', 'room_catalog', 'event_type', 'review_reason', 'status', 'cards', 'per_hour']),
  ('S2_near_pairs', array['pair', 'near_pairs']),
  ('S3', array['selection', 'suggestion_offered', 'stamp_reason', 'review_reason', 'cards']),
  ('S3_by_stamp', array['stamp_reason', 'review_reason', 'status', 'cards']),
  ('S4', array['contract', 'item_outcome', 'count_outcome', 'cards', 'undone',
    'manual_change_within_7_days']),
  ('S4_automatic_writes', array['cards', 'changes']),
  ('S5', array['day_utc', 'model', 'reads', 'unpriced_reads', 'usd', 'input_tokens',
    'output_tokens', 'orgs']),
  ('S7', array['contract', 'status', 'picture_pairs', 'legacy_picture', 'open_past_seven_days', 'cards']),
  ('S8', array['week_utc', 'aliases_written']),
  ('S8_taught_by', array['week_utc', 'taught_by', 'aliases_written'])
) as documented(id, columns);

select is(
  public.camera_scorecard('S2_near_pairs', current_setting('test.scorecard.org')::uuid,
    now() - interval '1 day', now() + interval '1 day') -> 'rows',
  '[{"pair": "movement + movement, same direction", "near_pairs": 1}]'::jsonb,
  'S2 counts the two cards one second apart as one near pair');
select is(
  public.camera_scorecard('S4_automatic_writes', current_setting('test.scorecard.org')::uuid,
    now() - interval '1 day', now() + interval '1 day') -> 'rows',
  '[{"cards": 0, "changes": 0}]'::jsonb,
  'S4 finds no camera change without a reviewer: the seeded change was approved');
select is(
  (public.camera_scorecard('S5', null, now() - interval '1 day', now() + interval '1 day')
    -> 'rows' -> 0 ->> 'reads')::int >= 1,
  true, 'S5 counts every organization without one being named');

-- Allowlists: unknown text is counted as other and never returned.
select ok(
  not (public.camera_scorecard(id, current_setting('test.scorecard.org')::uuid,
    now() - interval '1 day', now() + interval '1 day')::text like '%secret text%'),
  id || ' never returns text outside its allowlist')
from unnest(array['S0', 'S1', 'S2', 'S2_near_pairs', 'S3', 'S3_by_stamp', 'S4',
  'S4_automatic_writes', 'S7', 'S8', 'S8_taught_by']) id;
select ok(
  public.camera_scorecard('S2', current_setting('test.scorecard.org')::uuid,
    now() - interval '1 day', now() + interval '1 day') -> 'rows'
  @> '[{"contract": "other", "event_type": "other", "review_reason": "other"}]'::jsonb,
  'S2 counts an unlisted contract, event type and review reason as other');
select ok(
  public.camera_scorecard('S3', current_setting('test.scorecard.org')::uuid,
    now() - interval '1 day', now() + interval '1 day') -> 'rows'
  @> '[{"selection": "other", "stamp_reason": "other"}]'::jsonb,
  'S3 counts an unlisted catalog status and stamp reason as other');

-- Refusals.
select throws_ok(format('select public.camera_scorecard(%L, %L::uuid, now() - interval %L, now())',
  id, current_setting('test.scorecard.org'), '1 day'), '22023', null, 'refuses query id ' || id)
from unnest(array['S6', 'S9', 'S10', 's0', 'S0; drop table cameras', '']) id;
select throws_ok($$select public.camera_scorecard(null, null, now() - interval '1 day', now())$$,
  '22023', null, 'refuses a missing query id');
select throws_ok($$select public.camera_scorecard('S1', null, now() - interval '1 day', now())$$,
  '22023', null, 'an organization query needs an organization');
select throws_ok(format('select public.camera_scorecard(%L, %L::uuid, now(), now())',
  'S1', current_setting('test.scorecard.org')), '22023', null, 'an empty window is refused');
select throws_ok($$select public.camera_scorecard('S5', null, null, now())$$,
  '22023', null, 'a window needs a start');

-- The service role records runs; the table keeps them well formed.
select lives_ok($$insert into public.camera_scorecard_runs(query_id, organization_id, window_from,
  window_to, sql_version, repo_commit, rows) values ('S5', null, '2026-10-12', '2026-10-19',
  '20261022110000_camera_scorecard_runs', 'e2c305160', '[]')$$,
  'service role records an all-organization run');
select lives_ok(format($$insert into public.camera_scorecard_runs(query_id, organization_id,
  window_from, window_to, sql_version, repo_commit, rows) values ('S1', %L, '2026-10-12',
  '2026-10-19', '20261022110000_camera_scorecard_runs', null,
  '[{"state":"open","wait":"1: under 1 h","cards":1}]')$$, current_setting('test.scorecard.org')),
  'service role records an organization run');
select lives_ok(format($$insert into public.camera_scorecard_runs(query_id, organization_id,
  window_from, window_to, sql_version, repo_commit, rows) values ('S1', %L, '2026-10-19',
  '2026-10-26', '20261022110000_camera_scorecard_runs', null, '[]')$$,
  current_setting('test.scorecard.org')),
  'the next week of the same query is a new run');

-- One stored run per query, organization and week: a repeated delivery is refused.
select throws_ok($$insert into public.camera_scorecard_runs(query_id, organization_id, window_from,
  window_to, sql_version, rows) values ('S5', null, '2026-10-12', '2026-10-19',
  '20261022110000_camera_scorecard_runs', '[]')$$,
  '23505', null, 'the all-organization week is stored once');
select throws_ok(format($$insert into public.camera_scorecard_runs(query_id, organization_id,
  window_from, window_to, sql_version, rows) values ('S1', %L, '2026-10-12', '2026-10-19',
  '20261022110000_camera_scorecard_runs', '[]')$$, current_setting('test.scorecard.org')),
  '23505', null, 'an organization week is stored once');

select throws_ok(format($$insert into public.camera_scorecard_runs(query_id, organization_id,
  window_from, window_to, sql_version, repo_commit, rows) values (%s)$$, bad), code, null,
  'refuses ' || label)
from (values
  ('an organization query without an organization', $$'S1', null, '2026-09-07', '2026-09-14', '20261022110000_camera_scorecard_runs', null, '[]'$$, '23514'),
  ('S5 naming an organization', format($$'S5', %L, '2026-09-07', '2026-09-14', '20261022110000_camera_scorecard_runs', null, '[]'$$, current_setting('test.scorecard.org')), '23514'),
  ('an unknown query id', $$'S6', null, '2026-09-07', '2026-09-14', '20261022110000_camera_scorecard_runs', null, '[]'$$, '23514'),
  ('a sql version that is not a migration', $$'S5', null, '2026-09-07', '2026-09-14', 'main', null, '[]'$$, '23514'),
  ('a missing sql version', $$'S5', null, '2026-09-07', '2026-09-14', null, null, '[]'$$, '23502'),
  ('a commit that is not a sha', $$'S5', null, '2026-09-07', '2026-09-14', '20261022110000_camera_scorecard_runs', 'main', '[]'$$, '23514'),
  ('rows that are not a list', $$'S5', null, '2026-09-07', '2026-09-14', '20261022110000_camera_scorecard_runs', null, '{}'$$, '23514'),
  ('a window that ends before it starts', $$'S5', null, '2026-09-14', '2026-09-07', '20261022110000_camera_scorecard_runs', null, '[]'$$, '23514')
) as cases(label, bad, code);
select throws_ok('update public.camera_scorecard_runs set rows = rows', '42501', null,
  'runs are never updated');
select is((select count(*)::int from public.camera_scorecard_runs), 3, 'the service role reads the runs');
reset role;

select test_set_auth_uid(current_setting('test.scorecard.owner')::uuid);
select throws_ok('select * from public.camera_scorecard_runs', '42501', null, 'members cannot read runs');
select throws_ok($$insert into public.camera_scorecard_runs(query_id, window_from, window_to, rows)
  values ('S5', '2026-10-12', '2026-10-19', '[]')$$, '42501', null, 'members cannot record runs');
select throws_ok('update public.camera_scorecard_runs set rows = rows', '42501', null,
  'members cannot change runs');
select throws_ok($$select public.camera_scorecard('S5', null, now() - interval '1 day', now())$$,
  '42501', null, 'members cannot run the scorecard');
reset role;
set local role anon;
select throws_ok('select * from public.camera_scorecard_runs', '42501', null, 'anonymous callers cannot read runs');
select throws_ok($$insert into public.camera_scorecard_runs(query_id, window_from, window_to, rows)
  values ('S5', '2026-10-12', '2026-10-19', '[]')$$, '42501', null, 'anonymous callers cannot record runs');
select throws_ok('update public.camera_scorecard_runs set rows = rows', '42501', null,
  'anonymous callers cannot change runs');
select throws_ok($$select public.camera_scorecard('S5', null, now() - interval '1 day', now())$$,
  '42501', null, 'anonymous callers cannot run the scorecard');
reset role;

select * from finish();
rollback;

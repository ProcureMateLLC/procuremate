-- WS4-T5: camera_clip_reads is service-role only and holds valid numbers only.
\i supabase/tests/setup.sql
begin;
select no_plan();

select has_table('public', 'camera_clip_reads', 'clip read history exists');
select is((select relrowsecurity from pg_class where oid = 'public.camera_clip_reads'::regclass),
  true, 'RLS is enabled');
select is((select count(*)::int from pg_policy where polrelid = 'public.camera_clip_reads'::regclass),
  0, 'no policy opens it to members');
select table_privs_are('public', 'camera_clip_reads', 'anon', array[]::text[], 'anon holds no privilege');
select table_privs_are('public', 'camera_clip_reads', 'authenticated', array[]::text[],
  'members hold no privilege');
select table_privs_are('public', 'camera_clip_reads', 'service_role',
  array['SELECT', 'INSERT', 'DELETE'], 'service role inserts, reads and prunes; rows are never updated');
select ok(exists (
  select 1 from pg_constraint
  where conrelid = 'public.camera_clip_reads'::regclass
    and conname = 'camera_clip_reads_camera_fkey'
    and confrelid = 'public.cameras'::regclass
    and confdeltype = 'c'
), 'the camera is bound to its own organization and its reads go with it');

do $$
declare o uuid; u uuid; ob uuid; ub uuid;
begin
  select org_id, user_id into o, u from test_make_camera_org('clip_reads');
  select org_id, user_id into ob, ub from test_make_camera_org('clip_reads_other');
  perform set_config('test.clip.owner', u::text, true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  insert into cameras(id, organization_id, label, status, connection_type) values
    ('cc300000-0000-4000-8000-000000000001', o, 'Pantry', 'paused', 'rtsp'),
    ('cc300000-0000-4000-8000-000000000002', ob, 'Other', 'paused', 'rtsp');
  -- A complete read, as the recognize route writes it. Each case below changes one value.
  perform set_config('test.clip.base', jsonb_build_object(
    'organization_id', o, 'camera_id', 'cc300000-0000-4000-8000-000000000001',
    'occurred_at', '2026-10-22T14:00:05Z', 'captured_at', '2026-10-22T14:00:00Z',
    'contract', 'room-catalog-v2', 'model', 'gemini-3.8-flash-001', 'reasoning_effort', 'low',
    'max_tokens', 8192, 'outcome', 'read', 'unusable_reason', null, 'finish_reason', 'stop',
    'attempts', 1, 'provider_ms', 14250, 'frames', 12, 'clip_span_ms', 2750,
    'max_frame_gap_ms', 250, 'prompt_tokens', 37704, 'completion_tokens', 10,
    'thinking_tokens', 816, 'movements', 1, 'movements_with_product', 1,
    'movements_quantity_unchecked', 0, 'movements_salvaged', 0, 'choices_demoted', 0,
    'catalog_items', 7, 'catalog_truncated', false,
    'quality', '{"quality_frames":11,"luma_p50":88.1}'::jsonb)::text, true);
end $$;

-- The insert statement for the base row with one override (rolled back with the test).
create function test_clip_read_insert(p_override jsonb) returns text language sql as $$
  select format(
    'insert into public.camera_clip_reads select * from jsonb_populate_record('
    'null::public.camera_clip_reads, current_setting(%L)::jsonb '
    '|| jsonb_build_object(%L, gen_random_uuid()) || %L::jsonb)',
    'test.clip.base', 'id', p_override::text)
$$;

select test_set_auth_uid(current_setting('test.clip.owner')::uuid);
select throws_ok('select * from public.camera_clip_reads', '42501', null, 'members cannot read');
select throws_ok(test_clip_read_insert('{}'), '42501', null, 'members cannot insert');
reset role;
set local role anon;
select throws_ok('select * from public.camera_clip_reads', '42501', null, 'anonymous callers cannot read');
select throws_ok(test_clip_read_insert('{}'), '42501', null, 'anonymous callers cannot insert');
reset role;

set local role service_role;
select lives_ok(test_clip_read_insert('{}'), 'service role records a read');
select lives_ok(test_clip_read_insert('{"contract":"none","model":"gemini-3.8-flash",
  "outcome":"unusable","unusable_reason":"body_cut_off","finish_reason":null,"prompt_tokens":null,
  "completion_tokens":null,"thinking_tokens":null,"movements":null,"movements_with_product":null,
  "movements_quantity_unchecked":null,"movements_salvaged":null,"choices_demoted":null,
  "catalog_items":null,"catalog_truncated":null,"quality":null}'),
  'a body cut off after Google answered is recorded with unknown counts');
select lives_ok(test_clip_read_insert('{"outcome":"refused","finish_reason":null,"attempts":null,
  "prompt_tokens":null,"completion_tokens":null,"thinking_tokens":null,"movements":null}'),
  'a refused read is recorded');
select is((select count(*)::int from public.camera_clip_reads), 3, 'the service role reads every row');
select throws_ok('update public.camera_clip_reads set movements = 0', '42501', null,
  'rows are never updated');

select throws_ok(test_clip_read_insert(override), code, null, 'refuses ' || label)
from (values
  ('outcome x', '{"outcome":"x"}'::jsonb, '23514'),
  ('finish_reason Stop!', '{"finish_reason":"Stop!"}', '23514'),
  ('negative thinking tokens', '{"thinking_tokens":-1}', '23514'),
  ('unusable without a reason', '{"outcome":"unusable","finish_reason":"length"}', '23514'),
  ('a reason on a read', '{"unusable_reason":"stopped_early"}', '23514'),
  ('the stale cut_short reason', '{"outcome":"unusable","unusable_reason":"cut_short"}', '23514'),
  ('a served model path', '{"model":"models/gemini-3.8-flash"}', '23514'),
  ('an unknown contract', '{"contract":"room-catalog-v9"}', '23514'),
  ('an unknown reasoning effort', '{"reasoning_effort":"extreme"}', '23514'),
  ('one frame', '{"frames":1}', '23514'),
  ('more than 50 movements', '{"movements":51}', '23514'),
  ('quality that is not an object', '{"quality":[1]}', '23514'),
  ('a missing capture time', '{"captured_at":null}', '23502'),
  ('a camera from another organization',
    '{"camera_id":"cc300000-0000-4000-8000-000000000002"}', '23503')
) as cases(label, override, code);

select throws_ok(test_clip_read_insert(jsonb_build_object('quality',
  (select jsonb_object_agg('k' || i, md5(i::text)) from generate_series(1, 60) i))),
  '23514', null, 'refuses quality over 1 KiB');

reset role;
delete from public.cameras where id = 'cc300000-0000-4000-8000-000000000001';
select is((select count(*)::int from public.camera_clip_reads), 0, 'deleting the camera removes its reads');

select * from finish();
rollback;

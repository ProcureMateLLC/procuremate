-- 20261024061000 drops the two retired camera approval functions. A reviewer
-- approves a reading only through approve_inference_result_items, and the
-- whole-result writer that try_apply's 'review' branch still calls stays private.
\i supabase/tests/setup.sql
begin;
select plan(6);

select hasnt_function(
  'public',
  'approve_high_confidence_events',
  array['uuid', 'numeric'],
  'the retired bulk-approve function is gone'
);
select hasnt_function(
  'public',
  'approve_inference_result',
  array['uuid'],
  'the whole-result approval shortcut is gone'
);
select has_function(
  'public',
  'approve_inference_result_items',
  array['uuid', 'jsonb'],
  'item review remains the one public approval path'
);
select function_privs_are(
  'public',
  'approve_inference_result_items',
  array['uuid', 'jsonb'],
  'authenticated',
  array['EXECUTE'],
  'signed-in reviewers can still call item review'
);
select has_function(
  'camera_attribution',
  'legacy_approve',
  array['uuid'],
  'the whole-result writer try_apply still calls is kept'
);
select is(
  (
    select count(*)::integer
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      join pg_language l on l.oid = p.prolang
     where n.nspname in ('public', 'camera_attribution')
       and l.lanname in ('plpgsql', 'sql')
       and (p.prosrc ~ 'approve_inference_result[[:space:]]*[(]'
         or p.prosrc ~ 'approve_high_confidence_events')
  ),
  0,
  'no remaining function body calls a dropped approval'
);

select * from finish();
rollback;

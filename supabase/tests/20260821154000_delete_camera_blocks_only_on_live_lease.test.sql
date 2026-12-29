-- 20260821154000 narrowed remove_camera_safely's hosted-inference guard to a
-- LIVE lease: a completed lease with no result row (a quiet `no_change` check
-- the results route acknowledged without inserting) never stopped deletion.
-- 20261024060000 dropped the hosted transport and the remaining live-lease
-- guard with it, so no lease of any kind can block removal now.
\i supabase/tests/setup.sql
begin;
select plan(5);

-- The permanent "awaiting delivery" guard is gone.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'still processing or awaiting delivery',
  'deletion no longer raises the awaiting-delivery conflict'
);

-- No more correlating completed leases against inference_results.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'ir\.agent_request_id[[:space:]]*=[[:space:]]*hir\.agent_request_id',
  'deletion no longer requires a result row per completed lease'
);

-- The live-lease guard is gone with the table it read.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'hosted_inference_requests',
  'deletion no longer reads hosted inference leases'
);

-- And so is its conflict message.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'in the middle of a detection',
  'the retired live-lease conflict can no longer be raised'
);

-- The admin gate is still there.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) ~* 'admin access required to remove cameras',
  'deletion still requires an owner/manager caller'
);

select * from finish();
rollback;

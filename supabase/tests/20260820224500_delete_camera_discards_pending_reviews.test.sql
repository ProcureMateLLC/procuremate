-- PM-513's removal writer preserves the queue without blocking on it. The
-- admin/org boundary remains. The in-flight hosted-inference guard went with
-- the hosted transport in 20261024060000. The legacy deletion wrapper refuses
-- retained cameras so old clients cannot sweep evidence.
\i supabase/tests/setup.sql
begin;
select plan(4);

-- The old guard text must not survive in the definition.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'review this camera''''s pending detections',
  'deletion no longer raises the pending-detections conflict'
);

-- Nor its status predicate.
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'status[[:space:]]+in[[:space:]]*[(]''pending'',[[:space:]]*''needs_review''[)]',
  'deletion no longer inspects inference_results review status'
);

-- The hosted paid-work guard went with the hosted transport (20261024060000).
select ok(
  pg_get_functiondef(
    'public.remove_camera_safely(uuid)'::regprocedure
  ) !~* 'hosted_inference_requests',
  'deletion no longer consults the dropped hosted transport'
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

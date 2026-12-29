-- reject_all_inference_results (20260825004000) — the Camera review "Dismiss
-- all" sweep. Same authority as the per-row reject path, set-based: capability
-- gate, caller's own org, only rows still awaiting review, optional per-camera
-- scope. Rejection discards — it must never touch inventory counts.
\i supabase/tests/setup.sql
begin;
select plan(8);

select has_function(
  'public', 'reject_all_inference_results', array['uuid'],
  'the bulk dismiss RPC exists'
);

-- Same capability gate as reject_inference_result.
select ok(
  pg_get_functiondef(
    'public.reject_all_inference_results(uuid)'::regprocedure
  ) ~* 'role_has_capability[(]auth\.uid[(][)],\s*''vision\.accept''[)]',
  'the sweep requires the vision.accept capability'
);

-- Tenant boundary: the caller's org, resolved server-side, never a parameter.
select ok(
  pg_get_functiondef(
    'public.reject_all_inference_results(uuid)'::regprocedure
  ) ~* 'organization_id\s*=\s*v_org',
  'the sweep is scoped to current_organization_id()'
);

-- Only rows still awaiting review; a row decided in another tab is left alone.
select ok(
  pg_get_functiondef(
    'public.reject_all_inference_results(uuid)'::regprocedure
  ) ~* 'status\s*=\s*''needs_review''',
  'the sweep only touches needs_review rows'
);

-- Optional single-camera scope, ANDed under the org predicate.
select ok(
  pg_get_functiondef(
    'public.reject_all_inference_results(uuid)'::regprocedure
  ) ~* 'p_camera\s+is\s+null\s+or\s+camera_id\s*=\s*p_camera',
  'the sweep can be scoped to one camera'
);

-- It discards: status flips to rejected and the proposed deltas are cleared.
select ok(
  pg_get_functiondef(
    'public.reject_all_inference_results(uuid)'::regprocedure
  ) ~* 'set\s+status\s*=\s*''rejected'',\s*pending_deltas\s*=\s*null',
  'the sweep rejects and clears pending deltas'
);

-- And it must NEVER apply them: no path into the confidence gate or the
-- inventory writer may appear in the body.
select ok(
  pg_get_functiondef(
    'public.reject_all_inference_results(uuid)'::regprocedure
  ) !~* 'apply_(inference_result|inventory_change)',
  'the sweep never calls the apply path'
);

select ok(
  not has_function_privilege('anon', 'public.reject_all_inference_results(uuid)', 'execute'),
  'anon cannot execute the sweep'
);

select * from finish();
rollback;

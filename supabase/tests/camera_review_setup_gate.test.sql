begin;
\i supabase/tests/setup.sql
select set_config('request.jwt.claim.role','service_role',true);
\ir fixtures/camera_action_claims.sql
select no_plan();
select set_config('request.jwt.claim.sub','b9700000-0000-4000-8000-000000000001',true);

-- Exercise public RPCs directly: neither browser nor mobile can bypass by
-- inventing a reviewer item (source_index:null). No linked action is required.
-- The whole-result approve_inference_result was dropped (20261024061000); a
-- well-formed named answer (the room item, +2) takes its place beside the
-- empty one, so the setup gate is shown to refuse an answer it would apply.
select set_config('test.setup_gate.items',(select jsonb_build_array(jsonb_build_object(
  'source_index',null,'inventory_item_id',id,'quantity',2))::text
  from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),true);
create temp table blocked_reasons(reason text);
insert into blocked_reasons values ('starting_stock_unknown'),
  ('multiple_camera_coverage'),('camera_attribution_disabled'),('camera_observer_only'),
  ('semantic_evidence_invalid'),('package_unit_incompatible'),('quantity_out_of_range'),('future_private_reason');
create function pg_temp.check_reason(p_reason text) returns setof text language plpgsql as $$
begin
  update public.inference_results set status='needs_review',
    summary=jsonb_build_object('contract','semantic-v1','review_reason',p_reason)
    where id='b9600000-0000-4000-8000-000000000001';
  return next throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
      'b9600000-0000-4000-8000-000000000001',current_setting('test.setup_gate.items')),
    'P0001','conflict: camera review requires setup or a current stock check',p_reason||' blocks a named approval');
  return next throws_ok($q$select public.approve_inference_result_items('b9600000-0000-4000-8000-000000000001','[]')$q$,
    'P0001','conflict: camera review requires setup or a current stock check',p_reason||' blocks edited approval');
end $$;
select pg_temp.check_reason(reason) from blocked_reasons;
select is((select count(*)::integer from inventory_changes where organization_id='b9100000-0000-4000-8000-000000000001'),0,'blocked reviews write no stock');
select lives_ok($$select public.reject_inference_result('b9600000-0000-4000-8000-000000000001')$$,'blocked observation can still be dismissed');
select is((select status from inference_results where id='b9600000-0000-4000-8000-000000000001'),'rejected','dismissal remains explicit');
update inference_results set status='needs_review',summary='{"review_reason":"product_identity_ambiguous"}'
  where id='b9600000-0000-4000-8000-000000000002';
select lives_ok($$select camera_attribution.require_reviewable('b9600000-0000-4000-8000-000000000002')$$,'known identity ambiguity reaches the existing item review checks');
-- A reading held back only because no recognition policy is accepted is a
-- question a person can answer: it passes the setup gate and meets the
-- ordinary item checks (here, the empty answer is refused by those checks).
update inference_results set status='needs_review',
  summary='{"contract":"semantic-v1","review_reason":"semantic_policy_not_accepted"}'
  where id='b9600000-0000-4000-8000-000000000003';
select lives_ok($$select camera_attribution.require_reviewable('b9600000-0000-4000-8000-000000000003')$$,
  'an unaccepted-policy reading reaches the existing item review checks');
select throws_ok($$select public.approve_inference_result_items('b9600000-0000-4000-8000-000000000003','[]')$$,
  'P0001','invalid: approval must include at least one inventory change',
  'an unaccepted-policy reading is decided by the ordinary item checks, not the setup gate');
update inference_results set summary='{}' where id='b9600000-0000-4000-8000-000000000002';
select lives_ok($$select camera_attribution.require_reviewable('b9600000-0000-4000-8000-000000000002')$$,'ordinary review retains the existing checks');
select * from finish();
rollback;

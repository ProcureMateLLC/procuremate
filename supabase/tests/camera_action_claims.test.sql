begin;
\i supabase/tests/setup.sql
select set_config('request.jwt.claim.role','service_role',true);
\ir fixtures/camera_action_claims.sql
select no_plan();
-- The whole-result approve_inference_result was dropped (20261024061000). Every
-- review below names its answer through approve_inference_result_items: the
-- fixture's one room item, +2 (the reading's own quantity and direction), as a
-- reviewer-named row. No case below reaches the item checks; the payload is one
-- that would be applied if the guard under test were missing. A setting, not a
-- temp table, so the foreign reader can still build its call as authenticated.
select set_config('test.claims.items',(select jsonb_build_array(jsonb_build_object(
  'source_index',null,'inventory_item_id',id,'quantity',2))::text
  from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),true);
select is(camera_attribution.rollout_enabled(),false,'attribution is disabled by default');
select lives_ok($$select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000001',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000001')$$,'stage a counting candidate');
set local timezone='America/New_York';
select is((select camera_attribution.candidate_hash(ir) from inference_results ir
  where id='b9600000-0000-4000-8000-000000000001'),
  (select candidate_sha256 from camera_attribution.observations where result_id='b9600000-0000-4000-8000-000000000001'),
  'candidate hash is independent of database session timezone');
set local timezone='UTC';
select lives_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000001')$$,'disabled auto apply abstains');
select is((select count(*)::integer from inventory_changes where organization_id='b9100000-0000-4000-8000-000000000001'),0,'disabled means no stock write');
select is((select summary->>'review_reason' from inference_results where id='b9600000-0000-4000-8000-000000000001'),
  'camera_attribution_disabled','abstention explains disabled rollout');
select set_config('request.jwt.claim.sub','b9700000-0000-4000-8000-000000000001',true);
select throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000001',current_setting('test.claims.items')),
  'P0001','conflict: camera review requires setup or a current stock check','human review cannot bypass disabled rollout');
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000001',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000006');
select public.apply_inference_result('b9600000-0000-4000-8000-000000000006');
select public.reject_inference_result('b9600000-0000-4000-8000-000000000006');
create temp table rejected_observation as select status,pending_deltas,reviewed_by,reviewed_at,summary
  from inference_results where id='b9600000-0000-4000-8000-000000000006';
select public.apply_inference_result('b9600000-0000-4000-8000-000000000006');
select is((select status from inference_results where id='b9600000-0000-4000-8000-000000000006'),
  'rejected','disabled replay does not reopen a human rejection');
update inference_results set summary='{"contract":"text-v1"}',deltas='[{"quantity":1}]'
  where id='b9600000-0000-4000-8000-000000000008';
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000008',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000008');
select public.apply_inference_result('b9600000-0000-4000-8000-000000000008');
select is((select pending_deltas from inference_results where id='b9600000-0000-4000-8000-000000000008'),
  '[{"quantity":1}]'::jsonb,'disabled abstention preserves the proposed deltas');
select ok(not has_function_privilege('authenticated','camera_attribution.legacy_approve(uuid)','execute'),'legacy review cannot bypass claim');
select ok(not has_function_privilege('service_role','camera_attribution.legacy_apply(uuid)','execute'),'legacy auto cannot bypass claim');
select ok(not has_function_privilege('authenticated','camera_attribution.stage_action(uuid,uuid,bigint,uuid)','execute'),'browser cannot stage authority');
select ok(not has_schema_privilege('anon','camera_attribution','usage'),'anonymous cannot access attribution');
select ok(not has_table_privilege('authenticated','camera_attribution.areas','update'),'clients cannot self-assign authority');
select ok(not has_table_privilege('service_role','camera_attribution.commits','delete'),'service client cannot reopen claims');
select ok(pg_get_functiondef('public.apply_inference_result(uuid)'::regprocedure) like '%camera_attribution.try_apply%'
  and pg_get_functiondef('public.apply_inference_result(uuid)'::regprocedure) like '%camera_attribution.legacy_apply%',
  'public automatic entry delegates through the shared claim and existing gate');
select ok(to_regprocedure('public.approve_inference_result(uuid)') is null
  and pg_get_functiondef('public.approve_inference_result_items(uuid,jsonb)'::regprocedure) like '%camera_attribution.try_apply%',
  'the one public review entry point uses the shared claim');

-- Enable only inside this test transaction; ROLLBACK restores the shipped false body.
create or replace function camera_attribution.rollout_enabled() returns boolean
language sql stable set search_path='' as $$select true$$;
-- Reset only the fixture parked by the preceding disabled-rollout assertion.
update inference_results set status='pending' where id='b9600000-0000-4000-8000-000000000001';
select lives_ok($$select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000001',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000002')$$,'secondary observation joins the same action');
select throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000002',current_setting('test.claims.items')),
  'P0001','conflict: observation is not the counting view','observer has no independent approval');
select public.apply_inference_result('b9600000-0000-4000-8000-000000000002');
select is((select summary->>'review_reason' from inference_results where id='b9600000-0000-4000-8000-000000000002'),
  'camera_observer_only','early observer waits for its primary');
select lives_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000001')$$,'accepted primary uses existing semantic writer');
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),2,'one action adds two packages');
select is((select count(*)::integer from camera_attribution.commits),1,'one durable claim');
select lives_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000002',current_setting('test.claims.items')),
  'observer review after primary commits returns existing receipt');
select lives_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000002')$$,'secondary replay returns existing receipt');
select lives_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000001',current_setting('test.claims.items')),
  'review racing completed auto has no second write');
select is((select count(*)::integer from inventory_changes where organization_id='b9100000-0000-4000-8000-000000000001'),1,'one Activity entry across modes and observations');
select public.apply_inference_result('b9600000-0000-4000-8000-000000000006');
select results_eq($$select status,pending_deltas,reviewed_by,reviewed_at,summary from inference_results
  where id='b9600000-0000-4000-8000-000000000006'$$,
  $$select * from rejected_observation$$,'committed sibling replay preserves rejection and reviewer evidence');
select throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000006',current_setting('test.claims.items')),
  'P0001','conflict: camera action was already dismissed or decided','committed sibling cannot approve a rejected observation');
select undo_inventory_change((select unnest(change_ids) from camera_attribution.commits));
select lives_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000001')$$,'original retry after undo is safe');
select lives_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000002',current_setting('test.claims.items')),
  'observer approval after undo is safe');
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),0,'undo remains effective after retries');
select is((select count(*)::integer from camera_attribution.commits),1,'undo retains consumed claim');
select is((select count(*)::integer from inventory_changes where organization_id='b9100000-0000-4000-8000-000000000001'),2,'only original plus correction remain');

select throws_ok($$select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000002',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000001')$$,
  'P0001','conflict: observation already belongs to another action','source cannot be relabelled as a fresh action');
select throws_ok($$select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000003',
  'b9800000-0000-4000-8000-000000000001',2,'b9600000-0000-4000-8000-000000000003')$$,
  'P0001','conflict: coverage authority is not accepted','stale epoch rejected');
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000003',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000003');
update inference_results set summary=jsonb_set(summary,'{semantic,quantity}','3') where id='b9600000-0000-4000-8000-000000000003';
select throws_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000003')$$,
  'P0001','conflict: camera candidate changed','changed payload is not a retry');
update inference_results set summary=jsonb_set(summary,'{semantic,quantity}','2') where id='b9600000-0000-4000-8000-000000000003';
update camera_attribution.areas set authority_epoch=2;
select throws_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000003')$$,
  'P0001','conflict: coverage authority changed','handoff fences pending candidates');
update camera_attribution.areas set authority_epoch=1;
update zones set bounding_box='{"x":0.2,"y":0.1,"width":0.6,"height":0.8}'
  where camera_id='b9400000-0000-4000-8000-000000000001';
select throws_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000003')$$,
  'P0001','conflict: camera configuration changed','watched-area edit fences pending candidates');
update zones set bounding_box='{"x":0.1,"y":0.1,"width":0.7,"height":0.8}'
  where camera_id='b9400000-0000-4000-8000-000000000001';
update cameras set status='paused' where id='b9400000-0000-4000-8000-000000000001';
select throws_ok($$select public.apply_inference_result('b9600000-0000-4000-8000-000000000003')$$,
  'P0001','conflict: camera authority changed','paused camera cannot commit stale work');
update cameras set status='active' where id='b9400000-0000-4000-8000-000000000001';

-- Human-edited and unedited review use the same durable action claim.
update inference_results set status='needs_review',pending_deltas=jsonb_build_array(jsonb_build_object(
  'source_index',0,'inventory_item_id',(select id from inventory_items where organization_id=ir.organization_id),
  'quantity',2)) from inference_results ir where inference_results.id=ir.id and ir.id='b9600000-0000-4000-8000-000000000003';
create temp table review_items as select jsonb_build_array(jsonb_build_object('source_index',0,'inventory_item_id',id,'quantity',2)) items
  from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001';
select lives_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000003',(select items from review_items)),'edited review commits once');
select lives_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000003',(select items from review_items)),'identical edited review replay is safe');
select throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000003',(select jsonb_set(items,'{0,quantity}','3') from review_items)),
  'P0001','conflict: action was committed with a different decision','changed reviewed decision rejected');
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),2,'review retries count once');

-- Real second camera: the existing room-coverage gate remains load-bearing.
insert into cameras(id,organization_id,label,connection_type,status,agent_ref,room_id,
  needs_credentials,frame_egress_acknowledged_at,frame_egress_acknowledged_by)
select 'b9400000-0000-4000-8000-000000000002',organization_id,'Observer','rtsp','active',agent_ref,room_id,
  false,now(),frame_egress_acknowledged_by from cameras where id='b9400000-0000-4000-8000-000000000001';
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000004',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000004');
select public.apply_inference_result('b9600000-0000-4000-8000-000000000004');
select is((select summary->>'review_reason' from inference_results where id='b9600000-0000-4000-8000-000000000004'),
  'multiple_camera_coverage','attribution foundation does not relax multi-camera gate');
select is((select count(*)::integer from camera_attribution.commits where action_id='b9900000-0000-4000-8000-000000000004'),0,'abstention consumes no claim');
insert into zones(organization_id,camera_id,label,bounding_box)
select organization_id,'b9400000-0000-4000-8000-000000000002','Inventory area',bounding_box from zones
  where camera_id='b9400000-0000-4000-8000-000000000001';
update inference_results set camera_id='b9400000-0000-4000-8000-000000000002'
  where id='b9600000-0000-4000-8000-000000000005';
select throws_ok($$select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000005',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000005')$$,
  'P0001','conflict: counting action has not arrived','second physical camera cannot create counting authority');
select lives_ok($$select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000004',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000005')$$,
  'second physical camera can attach informational observation');
select throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000005',current_setting('test.claims.items')),
  'P0001','conflict: observation is not the counting view','second camera cannot independently approve the action');
select public.apply_inference_result('b9600000-0000-4000-8000-000000000005');
select is((select summary->>'review_reason' from inference_results where id='b9600000-0000-4000-8000-000000000005'),
  'camera_observer_only','observer automatic path explains abstention');
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),2,
  'extra camera and both automatic paths add no stock');

create temp table other_org as select * from test_make_camera_org('Foreign action reader');
select set_config('request.jwt.claim.role','authenticated',true);
select test_set_auth_uid((select user_id from other_org));
select is((select count(*)::integer from camera_attribution.areas),0,'foreign areas hidden by RLS');
select is((select count(*)::integer from camera_attribution.actions),0,'foreign actions hidden by RLS');
select is((select count(*)::integer from camera_attribution.observations),0,'foreign observations hidden by RLS');
select is((select count(*)::integer from camera_attribution.commits),0,'foreign commits hidden by RLS');
select throws_ok(format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000001',current_setting('test.claims.items')),
  'P0001','forbidden: result not in org','foreign result cannot be approved through consumed-claim shortcut');
reset role;
select * from finish();
rollback;

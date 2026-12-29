\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select no_plan();
select set_config('request.jwt.claim.role','service_role',false);
\ir fixtures/camera_action_claims_cleanup.sql
\ir fixtures/camera_action_claims.sql
-- This isolated test database is the ONLY place the foundation is enabled.
create or replace function camera_attribution.rollout_enabled() returns boolean
language sql stable set search_path='' as $$select true$$;
-- The whole-result approve_inference_result was dropped (20261024061000).
-- Reviews confirm the camera's proposal through approve_inference_result_items:
-- the room item +2 at source_index 0, exactly the pending_deltas set below.
-- Replays send identical items, so the claim sees the same decision.
select set_config('test.claims.review_items',(select jsonb_build_array(jsonb_build_object(
  'source_index',0,'inventory_item_id',id,'quantity',2))::text
  from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),false);
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000001',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000001');
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000001',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000002');
select extensions.dblink_connect('claim_first',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('claim_replay',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_connect('claim_observer',format('dbname=%L port=%s',current_database(),current_setting('port')));
select extensions.dblink_exec('claim_first', 'set request.jwt.claim.role=service_role; set statement_timeout=''15s''; begin');
select extensions.dblink_exec('claim_replay', 'set request.jwt.claim.role=service_role; set statement_timeout=''15s''');
select extensions.dblink_exec('claim_observer', 'set request.jwt.claim.sub=''b9700000-0000-4000-8000-000000000001''; set request.jwt.claim.role=authenticated; set statement_timeout=''15s''');
select * from extensions.dblink('claim_first',$$select public.apply_inference_result('b9600000-0000-4000-8000-000000000001')$$) as applied(result text);
select extensions.dblink_send_query('claim_replay',$$select public.apply_inference_result('b9600000-0000-4000-8000-000000000001')$$);
select extensions.dblink_send_query('claim_observer',format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000002',current_setting('test.claims.review_items')));
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('claim_replay'),1,'concurrent automatic retry waits');
select is(extensions.dblink_is_busy('claim_observer'),1,'review of a different observation waits for shared claim');
select extensions.dblink_exec('claim_first','commit');
select * from extensions.dblink_get_result('claim_replay') as applied(result text);
select * from extensions.dblink_get_result('claim_observer') as applied(result text);
-- Drain the asynchronous query completion before reusing connections.
select * from extensions.dblink_get_result('claim_replay') as applied(result text);
select * from extensions.dblink_get_result('claim_observer') as applied(result text);
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),2,'auto/auto/review race writes once');
select is((select count(*)::integer from camera_attribution.commits),1,'race has one durable commit');
select is((select count(*)::integer from inventory_changes where organization_id='b9100000-0000-4000-8000-000000000001'),1,'race has one ledger receipt');

-- A separate physical action of the SAME product must not be collapsed.
update inference_results set status='needs_review',pending_deltas=jsonb_build_array(jsonb_build_object(
  'source_index',0,'inventory_item_id',(select id from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),
  'quantity',2)) where id in('b9600000-0000-4000-8000-000000000003','b9600000-0000-4000-8000-000000000004');
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000003',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000003');
select camera_attribution.stage_action('b9900000-0000-4000-8000-000000000003',
  'b9800000-0000-4000-8000-000000000001',1,'b9600000-0000-4000-8000-000000000004');
select extensions.dblink_exec('claim_first', 'set request.jwt.claim.sub=''b9700000-0000-4000-8000-000000000001''; set request.jwt.claim.role=authenticated; begin');
select extensions.dblink_exec('claim_replay', 'set request.jwt.claim.sub=''b9700000-0000-4000-8000-000000000001''; set request.jwt.claim.role=authenticated');
select * from extensions.dblink('claim_first',format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000003',current_setting('test.claims.review_items'))) as applied(result text);
select extensions.dblink_send_query('claim_replay',format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000003',current_setting('test.claims.review_items')));
select extensions.dblink_send_query('claim_observer',format('select public.approve_inference_result_items(%L,%L::jsonb)',
  'b9600000-0000-4000-8000-000000000004',current_setting('test.claims.review_items')));
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('claim_replay'),1,'review replay waits for original review');
select is(extensions.dblink_is_busy('claim_observer'),1,'sibling review waits for original review');
select extensions.dblink_exec('claim_first','commit');
select * from extensions.dblink_get_result('claim_replay') as applied(result text);
select * from extensions.dblink_get_result('claim_observer') as applied(result text);
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),4,'two physical action IDs each count once');
select is((select count(*)::integer from camera_attribution.commits),2,'review race adds one separate claim');
select is((select count(*)::integer from inventory_changes where organization_id='b9100000-0000-4000-8000-000000000001'),2,'review/review race adds only one ledger row');
select * from extensions.dblink_get_result('claim_replay') as applied(result text);
select * from extensions.dblink_get_result('claim_observer') as applied(result text);
-- Delivery registration must serialize with a caller that initially sees an
-- unlinked result, otherwise the old result path could miss the new claim.
select extensions.dblink_exec('claim_first','set request.jwt.claim.role=service_role; begin');
select extensions.dblink_exec('claim_replay','set request.jwt.claim.role=service_role');
select * from extensions.dblink('claim_first',$$select camera_attribution.stage_action(
  'b9900000-0000-4000-8000-000000000006','b9800000-0000-4000-8000-000000000001',1,
  'b9600000-0000-4000-8000-000000000006')$$) as staged(action_id uuid);
select extensions.dblink_send_query('claim_replay',$$select public.apply_inference_result('b9600000-0000-4000-8000-000000000006')$$);
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('claim_replay'),1,'application waits for concurrent action registration');
select extensions.dblink_exec('claim_first','commit');
select * from extensions.dblink_get_result('claim_replay') as applied(result text);
select is((select count(*)::integer from camera_attribution.commits),3,'racing delivery cannot bypass action claim');
select is((select quantity_on_hand from inventory_items where organization_id='b9100000-0000-4000-8000-000000000001'),6,'third distinct action applies exactly once');
select extensions.dblink_disconnect('claim_first');
select extensions.dblink_disconnect('claim_replay');
select extensions.dblink_disconnect('claim_observer');

create or replace function camera_attribution.rollout_enabled() returns boolean
language sql stable set search_path='' as $$select false$$;
\ir fixtures/camera_action_claims_cleanup.sql
select * from finish();

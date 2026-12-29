\i supabase/tests/setup.sql
begin;
select no_plan();

-- Autonomous mode (PM-497, 20261022200000): one owner/manager switch, and a gate
-- that writes counted, matched readings without an exact reader policy while
-- every other reading keeps waiting for a person.
do $$
declare o uuid; u uuid; ob uuid; ub uuid; staff uuid; a uuid; c uuid; r uuid; l uuid; ci uuid; i uuid; box jsonb;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_autonomous_mode');
  select org_id,user_id into ob,ub from test_make_camera_org('camera_autonomous_mode_other');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','autonomous-mode-test-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  box := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Water','other','supplies','bottle') returning id into ci;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
    values(o,r,ci,'Acme Water','Acme','each',1,now()-interval '1 day') returning id into i;
  staff := gen_random_uuid();
  insert into auth.users(id,email,raw_app_meta_data,raw_user_meta_data)
    values(staff,'autonomous-staff@example.test','{}','{}');
  insert into users(id,organization_id,email,name,role)
    values(staff,o,'autonomous-staff@example.test','Staff','staff');
  perform set_config('test.auto.org',o::text,true);
  perform set_config('test.auto.owner',u::text,true);
  perform set_config('test.auto.other_org',ob::text,true);
  perform set_config('test.auto.other_owner',ub::text,true);
  perform set_config('test.auto.staff',staff::text,true);
  perform set_config('test.auto.agent',a::text,true);
  perform set_config('test.auto.camera',c::text,true);
  perform set_config('test.auto.room',r::text,true);
  perform set_config('test.auto.item',i::text,true);
end $$;

-- The reading the current Helper and route write for one counted take or return.
create function pg_temp.auto_result(p_direction text,p_qty integer,p_before integer,p_after integer,
  p_counted boolean default true,p_matched boolean default true,
  p_time timestamptz default clock_timestamp()) returns uuid language plpgsql as $$
declare r uuid := current_setting('test.auto.room')::uuid; c uuid := current_setting('test.auto.camera')::uuid;
  b jsonb; result_id uuid; s jsonb; catalog jsonb;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.jwt.claim.sub','',true);
  -- Real auth.uid() falls back to the claims JSON: clear the last signed-in owner.
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  catalog := camera_attribution.room_product_catalog(current_setting('test.auto.org')::uuid,r);
  s := jsonb_build_object('contract','semantic-v1','event_type','product_change',
    'semantic',jsonb_build_object('product',jsonb_build_object('name','Water','brand','Acme','variant','',
      'size','','package_type','bottle'),'quantity',p_qty,'quantity_basis','package_count','direction',p_direction,
      'model_id','sha256:'||repeat('d',64),'policy_id','sha256:'||repeat('e',64)),
    'catalog_selection',case when p_matched then jsonb_build_object('contract','room-catalog-v1',
      'snapshot_id',catalog->>'snapshot_id','status','matched','inventory_item_id',current_setting('test.auto.item'))
      else jsonb_build_object('contract','room-catalog-v1','snapshot_id',catalog->>'snapshot_id',
        'status','not_on_list','inventory_item_id',null) end,
    'observed_label',jsonb_build_object('visible_text','Acme Water','identity_readable',true));
  if p_counted then
    s := s || jsonb_build_object('quantity_evidence',jsonb_build_object('kind','individual',
      'packages_moved',p_qty,'units_per_package',1,'label_text','','before',p_before,'after',p_after));
  end if;
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
    values(current_setting('test.auto.org')::uuid,c,current_setting('test.auto.agent')::uuid,r,p_time,p_time,
      gen_random_uuid()::text,s,jsonb_build_array(jsonb_build_object('class_name','Acme Water',
        'quantity',case when p_direction='taken' then -p_qty else p_qty end,'quantity_basis','package_count','unit_name','bottle')),
      'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  perform public.apply_inference_result(result_id);
  return result_id;
end $$;

create function pg_temp.on_hand() returns integer language sql as $$
  select quantity_on_hand from inventory_items where id=current_setting('test.auto.item')::uuid $$;
create function pg_temp.writes(p_result uuid) returns integer language sql as $$
  select count(*)::integer from inventory_changes where inference_result_id=p_result $$;
create function pg_temp.reason(p_result uuid) returns text language sql as $$
  select status||':'||coalesce(summary->>'review_reason','') from inference_results where id=p_result $$;

create temp table auto_cases(label text primary key,id uuid);
grant select on auto_cases to authenticated;

-- ── The switch ─────────────────────────────────────────────────────────────
select ok(not has_function_privilege('anon','public.set_camera_autonomous_mode(boolean)','execute'),
  'anon cannot reach the switch');
select ok(has_function_privilege('authenticated','public.set_camera_autonomous_mode(boolean)','execute'),
  'signed-in people can call the switch, which checks their role');

-- Off by default: before anyone turns it on, a clear counted take waits.
insert into auto_cases values('before-on',pg_temp.auto_result('taken',1,1,0));
select is(pg_temp.reason((select id from auto_cases where label='before-on')),'needs_review:semantic_policy_not_accepted',
  'with the switch off a clear counted take waits for a person');
update inference_results set status='rejected',pending_deltas=null where id=(select id from auto_cases where label='before-on');

select test_set_auth_uid(current_setting('test.auto.staff')::uuid);
select throws_ok($$select public.set_camera_autonomous_mode(true)$$,'P0001','forbidden: capability',
  'staff cannot turn autonomous mode on');
reset role;
select is((select count(*)::integer from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.semantic_accepted_policy'),0,'a staff refusal writes no acceptance');

select test_set_auth_uid(gen_random_uuid());
select throws_ok($$select public.set_camera_autonomous_mode(true)$$,'P0001','forbidden: capability',
  'a caller outside any organization is refused');
reset role;

select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select throws_ok($$select public.set_camera_autonomous_mode(null)$$,'P0001','invalid: autonomous mode must be on or off',
  'the switch takes only on or off');
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','the owner turns autonomous mode on');
reset role;
select is((select value from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.auto_apply_enabled'),'true'::jsonb,'turning on writes the automatic-write switch');
select is((select value->>'mode' from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.semantic_accepted_policy'),'autonomous','turning on records an autonomous acceptance');
select is((select value->>'accepted_by' from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.semantic_accepted_policy'),current_setting('test.auto.owner'),'the acceptance names who turned it on');
select is((select count(*)::integer from audit_log where organization_id=current_setting('test.auto.org')::uuid
  and action='org_settings_updated' and target_id='vision.camera_autonomous_mode'
  and metadata->>'enabled'='true' and actor_user_id=current_setting('test.auto.owner')::uuid),1,
  'turning it on is audit-logged with who and on');
select is((select count(*)::integer from org_settings where organization_id=current_setting('test.auto.other_org')::uuid
  and key in ('vision.semantic_accepted_policy')),0,'another organization is untouched');

select test_set_auth_uid(current_setting('test.auto.other_owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','another owner turns on their own mode');
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','and off again');
reset role;
select is((select value->>'mode' from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.semantic_accepted_policy'),'autonomous','the other owner never reaches this organization');

-- ── The gate with autonomous mode on ──────────────────────────────────────
insert into auto_cases values('take',pg_temp.auto_result('taken',1,1,0));
select is(pg_temp.on_hand(),0,'a clear counted take updates the count right away');
select is(pg_temp.reason((select id from auto_cases where label='take')),'approved:','the take is applied, not queued');
select is((select notes::jsonb->>'acceptance' from inventory_changes
  where inference_result_id=(select id from auto_cases where label='take')),'autonomous',
  'the ledger says autonomous mode accepted it');
select is((select summary->'receipt'->>'acceptance' from inference_results
  where id=(select id from auto_cases where label='take')),'autonomous','so does the receipt');
select is((select created_by from inventory_changes where inference_result_id=(select id from auto_cases where label='take')),
  null::uuid,'no person is recorded for an automatic write');
select public.apply_inference_result((select id from auto_cases where label='take'));
select is(pg_temp.writes((select id from auto_cases where label='take')),1,'replaying the take writes once');

insert into auto_cases values('return',pg_temp.auto_result('added',1,0,1));
select is(pg_temp.on_hand(),1,'a clear counted return updates the count right away');

-- Everything else still waits for a person, and writes nothing.
insert into auto_cases values('unchecked',pg_temp.auto_result('taken',1,null,null,false));
select is(pg_temp.reason((select id from auto_cases where label='unchecked')),'needs_review:semantic_policy_not_accepted',
  'an unchecked count waits');
select is(pg_temp.writes((select id from auto_cases where label='unchecked')),0,'and writes nothing');
update inference_results set status='rejected',pending_deltas=null where id=(select id from auto_cases where label='unchecked');

insert into auto_cases values('unlisted',pg_temp.auto_result('added',1,0,1,true,false));
select is(pg_temp.reason((select id from auto_cases where label='unlisted')),'needs_review:product_identity_ambiguous',
  'an unmatched reading with an existing room product label waits for an identity decision');
select is((select count(*)::integer from inventory_items where organization_id=current_setting('test.auto.org')::uuid),1,
  'and never creates a duplicate product or room row');
update inference_results set status='rejected',pending_deltas=null where id=(select id from auto_cases where label='unlisted');

insert into auto_cases values('direction',pg_temp.auto_result('unknown',1,1,0));
select is(pg_temp.reason((select id from auto_cases where label='direction')),'needs_review:semantic_evidence_invalid',
  'an unread direction waits');
select is(pg_temp.writes((select id from auto_cases where label='direction')),0,'and writes nothing');
update inference_results set status='rejected',pending_deltas=null where id=(select id from auto_cases where label='direction');

insert into auto_cases values('unseen',pg_temp.auto_result('taken',1,null,null));
select is(pg_temp.reason((select id from auto_cases where label='unseen')),'needs_review:stock_count_unobserved',
  'a take whose shelf count was not seen waits');
update inference_results set status='rejected',pending_deltas=null where id=(select id from auto_cases where label='unseen');

insert into auto_cases values('mismatch',pg_temp.auto_result('taken',1,5,4));
select is(pg_temp.reason((select id from auto_cases where label='mismatch')),'needs_review:quantity_state_conflict',
  'a before count that differs from the record waits');
select is(pg_temp.on_hand(),1,'and leaves the count alone');
update inference_results set status='rejected',pending_deltas=null where id=(select id from auto_cases where label='mismatch');

-- Seen after the last write to the item, so it is the earlier movement.
insert into auto_cases values('earlier',pg_temp.auto_result('taken',1,null,null,false));
insert into auto_cases values('held',pg_temp.auto_result('taken',1,1,0));
select is(pg_temp.reason((select id from auto_cases where label='held')),'needs_review:earlier_movement_unresolved',
  'a reading held behind an earlier one for the same item waits');
select is(pg_temp.on_hand(),1,'and writes nothing ahead of it');
update inference_results set status='rejected',pending_deltas=null
  where id in (select id from auto_cases where label in ('earlier','held'));

-- A redrawn area needs no new acceptance: the next reading under it writes.
update zones set bounding_box='{"x":0.2,"y":0.1,"width":0.6,"height":0.8}'
  where camera_id=current_setting('test.auto.camera')::uuid and label='Inventory area';
insert into auto_cases values('redrawn',pg_temp.auto_result('taken',1,1,0));
select is(pg_temp.on_hand(),0,'after a redraw the next clear take still updates the count');

-- The legacy core never sees a current text question, even with every old flag set.
with question as (
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,agent_request_id,
    summary,deltas,status,monitoring_config_revision,source_monitoring_box)
  select current_setting('test.auto.org')::uuid,c.id,c.agent_ref,c.room_id,clock_timestamp(),gen_random_uuid()::text,
    '{"contract":"text-v1","event_type":"unresolved_activity","subject":"Acme Water"}'::jsonb,
    jsonb_build_array(jsonb_build_object('inventory_item_id',current_setting('test.auto.item'),'class_name','Acme Water',
      'quantity',-1,'confidence',0.99,'machine_corroborated',true,'event_evidence_verified',true,'quantity_basis','base_units')),
    'pending',public.camera_monitoring_config_revision(c.room_id,z.bounding_box),z.bounding_box
  from cameras c join zones z on z.camera_id=c.id and z.label='Inventory area'
  where c.id=current_setting('test.auto.camera')::uuid
  returning id)
insert into auto_cases select 'question',id from question;
select public.apply_inference_result((select id from auto_cases where label='question'));
select is((select status from inference_results where id=(select id from auto_cases where label='question')),'needs_review',
  'a text question still waits with autonomous mode on');
select is(pg_temp.writes((select id from auto_cases where label='question')),0,'and the legacy core writes nothing');

-- ── Off again ──────────────────────────────────────────────────────────────
select test_set_auth_uid(current_setting('test.auto.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','the owner turns autonomous mode off');
reset role;
select is((select value from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.auto_apply_enabled'),'false'::jsonb,'turning off clears the automatic-write switch');
select is((select count(*)::integer from org_settings where organization_id=current_setting('test.auto.org')::uuid
  and key='vision.semantic_accepted_policy'),0,'and removes the autonomous acceptance');
select is((select count(*)::integer from audit_log where organization_id=current_setting('test.auto.org')::uuid
  and target_id='vision.camera_autonomous_mode' and metadata->>'enabled'='false'),1,'turning it off is audit-logged');
insert into auto_cases values('after-off',pg_temp.auto_result('added',1,0,1));
select is(pg_temp.reason((select id from auto_cases where label='after-off')),'needs_review:semantic_policy_not_accepted',
  'after turning it off a clear return waits for a person again');
select is(pg_temp.on_hand(),0,'and the count stays as the person left it');
select is(pg_temp.writes((select id from auto_cases where label='take')),1,'turning it off erases no earlier change');

select * from finish();
rollback;

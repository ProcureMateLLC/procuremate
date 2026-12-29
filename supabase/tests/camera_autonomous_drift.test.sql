\i supabase/tests/setup.sql
begin;
select no_plan();

-- Autonomous mode, part A3 (20261023193000): drift for takes, per workspace, behind
-- a private switch; possible_recorded_duplicate; the final trigger's drift exception;
-- and the sealed-package backstop for automatic writes. The earlier branches are
-- carried here too: a plain autonomous write, an exact accepted policy and the halt.
do $$
declare o uuid; u uuid; a uuid; c uuid; r uuid; l uuid; ci uuid; ci2 uuid; i uuid; i2 uuid; box jsonb;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_autonomous_drift');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Pantry') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','autonomous-drift-test-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Pantry','rtsp','active',a,r,false,now(),u) returning id into c;
  box := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Water','other','supplies','bottle') returning id into ci;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Soap','other','supplies','bottle') returning id into ci2;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
    values(o,r,ci,'Acme Water','Acme','each',30,now()-interval '1 day') returning id into i;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,brand,unit,quantity_on_hand,created_at)
    values(o,r,ci2,'Acme Soap','Acme','each',10,now()-interval '1 day') returning id into i2;
  perform set_config('test.drift.org',o::text,true);
  perform set_config('test.drift.owner',u::text,true);
  perform set_config('test.drift.agent',a::text,true);
  perform set_config('test.drift.camera',c::text,true);
  perform set_config('test.drift.room',r::text,true);
  perform set_config('test.drift.item',i::text,true);
  perform set_config('test.drift.water',i::text,true);
  perform set_config('test.drift.soap',i2::text,true);
  perform set_config('test.drift.canonical_water',ci::text,true);
end $$;

-- The reading the current Helper and route write for one counted take or return of
-- the current test item (test.drift.item), seen at p_time. p_gate false leaves it pending.
create function pg_temp.reading(p_direction text,p_qty integer,p_before integer,p_after integer,
  p_package text default 'bottle',p_time timestamptz default clock_timestamp(),p_gate boolean default true)
returns uuid language plpgsql as $$
declare r uuid := current_setting('test.drift.room')::uuid; c uuid := current_setting('test.drift.camera')::uuid;
  b jsonb; result_id uuid; s jsonb; catalog jsonb; v_name text;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.jwt.claim.sub','',true);
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  select bounding_box into b from zones where camera_id=c and label='Inventory area' limit 1;
  select pg_catalog.replace(display_name,'Acme ','') into v_name from inventory_items
    where id=current_setting('test.drift.item')::uuid;
  catalog := camera_attribution.room_product_catalog(current_setting('test.drift.org')::uuid,r);
  s := jsonb_build_object('contract','semantic-v1','event_type','product_change',
    'semantic',jsonb_build_object('product',jsonb_build_object('name',v_name,'brand','Acme','variant','',
      'size','','package_type',p_package),'quantity',p_qty,'quantity_basis','package_count','direction',p_direction,
      'model_id','sha256:'||repeat('d',64),'policy_id','sha256:'||repeat('e',64)),
    'catalog_selection',jsonb_build_object('contract','room-catalog-v1',
      'snapshot_id',catalog->>'snapshot_id','status','matched','inventory_item_id',current_setting('test.drift.item')),
    'observed_label',jsonb_build_object('visible_text','Acme '||v_name,'identity_readable',true),
    'quantity_evidence',jsonb_build_object('kind','individual','packages_moved',p_qty,'units_per_package',1,
      'label_text','','before',p_before,'after',p_after));
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,created_at,
    agent_request_id,summary,deltas,status,monitoring_config_revision,source_monitoring_box)
    values(current_setting('test.drift.org')::uuid,c,current_setting('test.drift.agent')::uuid,r,p_time,p_time,
      gen_random_uuid()::text,s,jsonb_build_array(jsonb_build_object('class_name','Acme '||v_name,
        'quantity',case when p_direction='taken' then -p_qty else p_qty end,'quantity_basis','package_count','unit_name',p_package)),
      'pending',public.camera_monitoring_config_revision(r,b),b) returning id into result_id;
  if p_gate then perform public.apply_inference_result(result_id); end if;
  return result_id;
end $$;

create temp table drift_cases(label text primary key,id uuid);
grant select on drift_cases to authenticated;

create function pg_temp.id(p_label text) returns uuid language sql as $$
  select id from drift_cases where label=p_label $$;
create function pg_temp.on_hand() returns integer language sql as $$
  select quantity_on_hand from inventory_items where id=current_setting('test.drift.item')::uuid $$;
create function pg_temp.reason(p_result uuid) returns text language sql as $$
  select status||':'||coalesce(summary->>'review_reason','') from inference_results where id=p_result $$;
create function pg_temp.acceptance(p_result uuid) returns text language sql as $$
  select summary->'receipt'->>'acceptance' from inference_results where id=p_result $$;
create function pg_temp.dismiss(p_label text) returns void language sql as $$
  update inference_results set status='rejected',pending_deltas=null
   where id=(select id from drift_cases where label=p_label) $$;
-- A change made by hand (no camera reading behind it), stamped at p_at.
create function pg_temp.by_hand(p_delta integer,p_source text,p_at timestamptz) returns uuid
language plpgsql as $$
declare v uuid;
begin
  v := public.apply_inventory_change(current_setting('test.drift.org')::uuid,current_setting('test.drift.item')::uuid,
    p_delta,p_source::inventory_change_source_t,null::uuid,'{"kind":"user_stated"}',current_setting('test.drift.owner')::uuid);
  update inventory_changes set created_at=p_at where id=v;
  return v;
end $$;
-- When the camera last saw the current item: every decided camera reading of it, and
-- every change behind one, moves to p_at.
create function pg_temp.camera_last_saw(p_at timestamptz) returns void language sql as $$
  update inference_results set captured_at=p_at,created_at=p_at
   where status in ('approved','rejected')
     and lower(summary->'catalog_selection'->>'inventory_item_id')=current_setting('test.drift.item');
  update inventory_changes set created_at=p_at
   where inventory_item_id=current_setting('test.drift.item')::uuid and inference_result_id is not null $$;
-- Nothing by hand near: every change by hand of the current item moves a day back.
create function pg_temp.quiet_hands() returns void language sql as $$
  update inventory_changes set created_at=now()-interval '1 day'
   where inventory_item_id=current_setting('test.drift.item')::uuid and inference_result_id is null $$;
create function pg_temp.drift_for(p_orgs uuid[]) returns void language sql as $$
  update camera_attribution.autonomy_drift set organization_ids=p_orgs,reason='test' $$;
create function pg_temp.approve(p_result uuid,p_qty integer) returns text language sql as $$
  select format('select public.approve_inference_result_items(%L::uuid,%L::jsonb)',p_result,
    jsonb_build_array(jsonb_build_object('source_index',0,
      'inventory_item_id',current_setting('test.drift.item'),'quantity',p_qty)))
$$;
grant execute on function pg_temp.approve(uuid,integer),pg_temp.id(text) to authenticated;

-- ── The new objects are private, and the switch ships off ───────────────────
select ok(not has_table_privilege(role,'camera_attribution.autonomy_drift',privilege),
  format('%s cannot %s the drift switch',role,privilege))
  from (values('anon'),('authenticated'),('public'),('service_role')) roles(role),
       (values('select'),('insert'),('update'),('delete')) privileges(privilege);
select ok(not has_function_privilege(role,fn,'execute'),format('%s cannot call %s',role,fn))
  from (values('anon'),('authenticated'),('public'),('service_role')) roles(role),
       (values('camera_attribution.drift_writes_enabled(uuid)'),
              ('camera_attribution.autonomous_drift_on(uuid)'),
              ('camera_attribution.recorded_change_near(uuid,uuid)')) fns(fn);
select is((select organization_ids from camera_attribution.autonomy_drift),'{}'::uuid[],
  'drift ships on for no workspace');
select ok(not camera_attribution.drift_writes_enabled(current_setting('test.drift.org')::uuid),
  'so it is off for this one');
update camera_attribution.autonomy_drift
   set reason='audit',updated_by='someone-else',updated_at='2000-01-01';
select is((select updated_by from camera_attribution.autonomy_drift),current_user::text,
  'every change to the switch is stamped with who made it, whatever the update says');
select is((select updated_at from camera_attribution.autonomy_drift),now(),'and when');
select pg_temp.drift_for(array[gen_random_uuid()]);

select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','the owner turns autonomous mode on');
reset role;

-- ── Earlier branch: a plain autonomous write is unchanged ───────────────────
insert into drift_cases values('equal',pg_temp.reading('taken',1,30,29));
select is(pg_temp.reason(pg_temp.id('equal')),'approved:','a before count equal to the record still applies');
select is(pg_temp.acceptance(pg_temp.id('equal')),'autonomous','stamped autonomous, not drift');
select ok(not (select summary->'receipt' ? 'drift' from inference_results where id=pg_temp.id('equal')),
  'with no drift detail');
select is(pg_temp.on_hand(),29,'the count moves once');

-- ── Drift on for another workspace only: this one waits, exactly as before ──
insert into drift_cases values('off-diff',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('off-diff')),'needs_review:quantity_state_conflict',
  'a different before count waits while drift is off for this workspace');
select pg_temp.dismiss('off-diff');
insert into drift_cases values('off-null',pg_temp.reading('taken',1,null,null));
select is(pg_temp.reason(pg_temp.id('off-null')),'needs_review:stock_count_unobserved','and so does an unseen one');
select pg_temp.dismiss('off-null');
select is(pg_temp.on_hand(),29,'nothing was written');

-- ── Drift on for this workspace: a take applies the camera's change ─────────
select pg_temp.drift_for(array[current_setting('test.drift.org')::uuid]);
select ok(camera_attribution.drift_writes_enabled(current_setting('test.drift.org')::uuid),'drift is on for it');
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
insert into drift_cases values('drift',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('drift')),'approved:','a take whose before count differs now applies');
select is(pg_temp.acceptance(pg_temp.id('drift')),'autonomous_drift','stamped autonomous_drift');
select is(pg_temp.on_hand(),28,'the change is applied to the record (29 - 1), never set to the camera''s 39');
select is((select summary->'receipt'->'drift' from inference_results where id=pg_temp.id('drift')),
  '{"recorded": 29, "seen_before": 40}'::jsonb,'the receipt keeps what the camera saw beside the record it changed');
select is((select notes::jsonb->>'acceptance' from inventory_changes where inference_result_id=pg_temp.id('drift')),
  'autonomous_drift','and so does the ledger note');
select ok((select created_by is null from inventory_changes where inference_result_id=pg_temp.id('drift')),
  'no person is recorded on it');

select pg_temp.camera_last_saw(now()-interval '5 hours');
insert into drift_cases values('null-one',pg_temp.reading('taken',1,null,null));
select is(pg_temp.reason(pg_temp.id('null-one')),'approved:','an unseen before count applies for a single package taken');
select is((select summary->'receipt'->'drift'->'seen_before' from inference_results where id=pg_temp.id('null-one')),
  'null'::jsonb,'with no before count to show');
select is(pg_temp.on_hand(),27,'-1');
insert into drift_cases values('null-two',pg_temp.reading('taken',2,null,null));
select is(pg_temp.reason(pg_temp.id('null-two')),'needs_review:stock_count_unobserved',
  'two packages with no before count still wait');
select pg_temp.dismiss('null-two');

-- ── Only a take drifts ──────────────────────────────────────────────────────
select pg_temp.camera_last_saw(now()-interval '5 hours');
insert into drift_cases values('put-back',pg_temp.reading('added',1,40,41));
select is(pg_temp.reason(pg_temp.id('put-back')),'needs_review:quantity_state_conflict',
  'a put-back whose before count differs still waits for a person');
select pg_temp.dismiss('put-back');
insert into drift_cases values('put-unseen',pg_temp.reading('added',1,null,null));
select is(pg_temp.reason(pg_temp.id('put-unseen')),'needs_review:stock_count_unobserved',
  'and so does an unseen one');
select pg_temp.dismiss('put-unseen');
select is(pg_temp.on_hand(),27,'neither wrote anything');

-- ── possible_recorded_duplicate ───────────────────────────────────────────
-- Trace A: a delivery at 09:00, a take seen at 10:00 and confirmed by a person at
-- 10:30, the put-away seen at 13:00. The take is held behind the delivery; the
-- put-away is not a take, so it waits for a person and is never added twice.
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
select pg_temp.by_hand(24,'vendor_delivery',now()-interval '4 hours');
insert into drift_cases values('trace-a-take',pg_temp.reading('taken',1,99,98,'bottle',now()-interval '3 hours'));
select is(pg_temp.reason(pg_temp.id('trace-a-take')),'needs_review:possible_recorded_duplicate',
  'trace A: the take an hour after the delivery waits for a person');
select pg_temp.camera_last_saw(now()-interval '3 hours');
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select lives_ok(pg_temp.approve(pg_temp.id('trace-a-take'),-1),'trace A: a person confirms the take');
reset role;
update inventory_changes set created_at=now()-interval '150 minutes'
 where inference_result_id=pg_temp.id('trace-a-take');
select set_config('test.drift.trace_a',pg_temp.on_hand()::text,true);
insert into drift_cases values('trace-a-put',pg_temp.reading('added',24,5,29));
select is(pg_temp.reason(pg_temp.id('trace-a-put')),'needs_review:quantity_state_conflict',
  'trace A: the put-away of the delivered stock waits for a person');
select is(pg_temp.on_hand(),current_setting('test.drift.trace_a')::integer,'trace A: and adds nothing');
select pg_temp.dismiss('trace-a-put');

-- Trace B: a quick adjust of +6 (source manual), then the camera sees 6 go on the shelf.
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
select pg_temp.by_hand(6,'manual',clock_timestamp()-interval '30 minutes');
select set_config('test.drift.trace_b',pg_temp.on_hand()::text,true);
insert into drift_cases values('trace-b',pg_temp.reading('added',6,2,8));
select is(pg_temp.reason(pg_temp.id('trace-b')),'needs_review:possible_recorded_duplicate',
  'trace B: a put-away right after a quick adjust may be that stock');
select is(pg_temp.on_hand(),current_setting('test.drift.trace_b')::integer,'trace B: and adds nothing');
select is(public.release_held_camera_readings(current_setting('test.drift.org')::uuid,
  current_setting('test.drift.item')::uuid),0,'a stock hold: never released automatically');
select pg_temp.dismiss('trace-b');

-- A manual -1 30 minutes before a take.
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
select pg_temp.by_hand(-1,'manual',clock_timestamp()-interval '30 minutes');
select set_config('test.drift.manual_take',pg_temp.on_hand()::text,true);
insert into drift_cases values('manual-take',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('manual-take')),'needs_review:possible_recorded_duplicate',
  'a take right after a manual -1 may be that use');
select is(pg_temp.on_hand(),current_setting('test.drift.manual_take')::integer,'and takes nothing by itself');
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select lives_ok(pg_temp.approve(pg_temp.id('manual-take'),-1),'a person may still confirm it');
reset role;
select is(pg_temp.on_hand(),current_setting('test.drift.manual_take')::integer-1,'their confirm applies it');

-- An add of the same product that merged into the row, then a take.
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select is(public.create_inventory_item(current_setting('test.drift.canonical_water')::uuid,'Acme Water',2,
  'manual',null::uuid,current_setting('test.drift.room')::uuid),current_setting('test.drift.item')::uuid,
  'adding the same product merges into the room''s row');
reset role;
update inventory_changes set created_at=clock_timestamp()-interval '20 minutes'
 where inventory_item_id=current_setting('test.drift.item')::uuid and inference_result_id is null
   and created_at=now();
insert into drift_cases values('merge-take',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('merge-take')),'needs_review:possible_recorded_duplicate',
  'a take right after an add that merged in waits for a person');
select pg_temp.dismiss('merge-take');

-- An Undo by hand counts too.
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
select set_config('test.drift.undo_target',pg_temp.by_hand(1,'manual',now()-interval '1 day')::text,true);
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select ok(public.undo_inventory_change(current_setting('test.drift.undo_target')::uuid) is not null,
  'a person undoes an old change');
reset role;
update inventory_changes set created_at=clock_timestamp()-interval '10 minutes'
 where undo_of_change_id=current_setting('test.drift.undo_target')::uuid;
insert into drift_cases values('undo-take',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('undo-take')),'needs_review:possible_recorded_duplicate',
  'a take right after an Undo by hand waits for a person');
select pg_temp.dismiss('undo-take');

-- The window reaches back to when the camera last saw the item, a dismissed reading
-- included, or 2 hours before this reading, whichever is earlier.
select pg_temp.quiet_hands();
select pg_temp.by_hand(2,'vendor_delivery',now()-interval '5 hours');
select pg_temp.camera_last_saw(now()-interval '3 hours');
insert into drift_cases values('after-seen',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('after-seen')),'approved:',
  'a delivery before the camera last saw the item, and over 2 hours ago, does not hold a take');
select is(pg_temp.acceptance(pg_temp.id('after-seen')),'autonomous_drift','it drifts');
select pg_temp.quiet_hands();
select pg_temp.by_hand(2,'vendor_delivery',now()-interval '3 hours');
select pg_temp.camera_last_saw(now()-interval '5 hours');
insert into drift_cases values('since-seen',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('since-seen')),'needs_review:possible_recorded_duplicate',
  'a delivery since the camera last saw the item holds a take, however long ago');
select pg_temp.dismiss('since-seen');
select pg_temp.quiet_hands();
select pg_temp.by_hand(2,'vendor_delivery',clock_timestamp()-interval '90 minutes');
select pg_temp.camera_last_saw(clock_timestamp()-interval '30 minutes');
insert into drift_cases values('two-hours',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('two-hours')),'needs_review:possible_recorded_duplicate',
  'a delivery within 2 hours of the take holds it, even before the camera last saw the item');
select pg_temp.dismiss('two-hours');

-- An item the camera has never seen: any change by hand holds a drift.
select set_config('test.drift.item',current_setting('test.drift.soap'),true);
select pg_temp.by_hand(1,'vendor_delivery',now()-interval '10 hours');
insert into drift_cases values('soap-never',pg_temp.reading('taken',1,9,8));
select is(pg_temp.reason(pg_temp.id('soap-never')),'needs_review:possible_recorded_duplicate',
  'with no camera reading of the item ever, every change by hand is in the window');
select pg_temp.dismiss('soap-never');
select set_config('test.drift.item',current_setting('test.drift.water'),true);

-- ── The final trigger: only a stamped take, only while drift may write ──────
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
-- A reading the gate never ran on, with its camera change already linked: the
-- trigger alone decides whether it may be approved.
create function pg_temp.forge(p_label text,p_receipt jsonb) returns void language plpgsql as $$
declare v_result uuid; v_change uuid;
begin
  v_result := pg_temp.reading('taken',1,40,39,'bottle',clock_timestamp(),false);
  insert into drift_cases values(p_label,v_result);
  v_change := public.apply_inventory_change(current_setting('test.drift.org')::uuid,
    current_setting('test.drift.item')::uuid,-1,'camera',null::uuid,'{"kind":"test"}',null::uuid);
  update inventory_changes set inference_result_id=v_result where id=v_change;
  perform set_config('test.drift.forged_receipt',coalesce(p_receipt::text,''),true);
end $$;
create function pg_temp.approve_forged(p_label text) returns text language sql as $$
  select format('update inference_results set status=''approved'',summary=summary%s where id=%L',
    case when current_setting('test.drift.forged_receipt')='' then ''
      else '||'||quote_literal(current_setting('test.drift.forged_receipt'))||'::jsonb' end,
    pg_temp.id(p_label)) $$;
select pg_temp.forge('no-stamp',null);
select throws_ok(pg_temp.approve_forged('no-stamp'),'conflict: camera starting count differs from stock',
  'with drift on, an automatic approval with no stamp is still checked');
select pg_temp.dismiss('no-stamp');
select pg_temp.forge('auto-stamp','{"receipt":{"acceptance":"autonomous"}}');
select throws_ok(pg_temp.approve_forged('auto-stamp'),'conflict: camera starting count differs from stock',
  'an autonomous stamp with a differing before count is refused');
select pg_temp.dismiss('auto-stamp');
select pg_temp.forge('drift-stamp','{"receipt":{"acceptance":"autonomous_drift"}}');
update camera_attribution.autonomy_halt set halted=true,reason='test brake',updated_at=now();
select throws_ok(pg_temp.approve_forged('drift-stamp'),'conflict: camera starting count differs from stock',
  'a drift stamp is refused at the trigger while the halt is set');
update camera_attribution.autonomy_halt set halted=false,reason=null,updated_at=now();
select pg_temp.drift_for(array[gen_random_uuid()]);
select throws_ok(pg_temp.approve_forged('drift-stamp'),'conflict: camera starting count differs from stock',
  'and while drift is off for the workspace');
select pg_temp.drift_for(array[current_setting('test.drift.org')::uuid]);
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','with autonomous mode off');
reset role;
select throws_ok(pg_temp.approve_forged('drift-stamp'),'conflict: camera starting count differs from stock',
  'and while the workspace''s autonomous mode is off');
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(true))->>'enabled'),'true','autonomous mode back on');
reset role;
select lives_ok(pg_temp.approve_forged('drift-stamp'),'a drift stamp on a take passes while drift may write');

-- ── The halt still stops drift in the gate ─────────────────────────────────
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
update camera_attribution.autonomy_halt set halted=true,reason='test brake',updated_at=now();
select set_config('test.drift.before_halt',pg_temp.on_hand()::text,true);
insert into drift_cases values('halted',pg_temp.reading('taken',1,40,39));
select is(pg_temp.reason(pg_temp.id('halted')),'needs_review:semantic_policy_not_accepted',
  'with the halt set a drift reading waits for a person');
select is(pg_temp.on_hand(),current_setting('test.drift.before_halt')::integer,'and writes nothing');
update camera_attribution.autonomy_halt set halted=false,reason=null,updated_at=now();
select pg_temp.dismiss('halted');

-- ── Sealed packages: never written by themselves; the one tap is unchanged ──
select pg_temp.camera_last_saw(now()-interval '5 hours');
select set_config('test.drift.before_sealed',pg_temp.on_hand()::text,true);
create function pg_temp.sealed(p_label text,p_package text) returns text language plpgsql as $$
declare v uuid;
begin
  v := pg_temp.reading('taken',1,pg_temp.on_hand(),pg_temp.on_hand()-1,p_package);
  insert into drift_cases values(p_label,v);
  return (select coalesce(summary->'catalog_suggestion'->>'reason','')||':'||status||':'
      ||coalesce(summary->>'review_reason','') from inference_results where id=v);
end $$;
select is(pg_temp.sealed('sealed-box','box'),'survived:needs_review:semantic_policy_not_accepted',
  'a box read as one item keeps its one-tap suggestion but never writes by itself');
select pg_temp.dismiss('sealed-box');
select is(pg_temp.sealed('sealed-bag','bag'),'survived:needs_review:semantic_policy_not_accepted','nor a bag');
select pg_temp.dismiss('sealed-bag');
select is(pg_temp.sealed('sealed-carton','carton'),'survived:needs_review:semantic_policy_not_accepted','nor a carton');
select pg_temp.dismiss('sealed-carton');
select is(pg_temp.sealed('sealed-packet','packet'),'survived:needs_review:semantic_policy_not_accepted','nor a packet');
select pg_temp.dismiss('sealed-packet');
select is(pg_temp.on_hand(),current_setting('test.drift.before_sealed')::integer,'none of them wrote');
select is(pg_temp.sealed('sealed-bottle','bottle'),'survived:approved:','a bottle read as one item still writes');
update inventory_items set unit='box' where id=current_setting('test.drift.item')::uuid;
select is(pg_temp.sealed('box-row','box'),'survived:approved:','a row counted in boxes takes a box by itself');
update inventory_items set unit='each' where id=current_setting('test.drift.item')::uuid;

-- ── Earlier branch: an exact accepted policy never drifts ────────────────────
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select is((select (public.set_camera_autonomous_mode(false))->>'enabled'),'false','the owner turns autonomous mode off');
reset role;
insert into org_settings(organization_id,key,value)
  select current_setting('test.drift.org')::uuid,'vision.semantic_accepted_policy',
    jsonb_build_object('model_id','sha256:'||repeat('d',64),'policy_id','sha256:'||repeat('e',64),
      'evaluation_receipt_sha256',repeat('c',64),'camera_id',current_setting('test.drift.camera'),
      'room_id',current_setting('test.drift.room'),
      'config_revision',public.camera_monitoring_config_revision(current_setting('test.drift.room')::uuid,
        (select bounding_box from zones where camera_id=current_setting('test.drift.camera')::uuid limit 1)))
  on conflict(organization_id,key) do update set value=excluded.value;
update org_settings set value='true'::jsonb
 where organization_id=current_setting('test.drift.org')::uuid and key='vision.auto_apply_enabled';
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
insert into drift_cases values('policy-equal',pg_temp.reading('taken',1,pg_temp.on_hand(),pg_temp.on_hand()-1));
select is(pg_temp.reason(pg_temp.id('policy-equal')),'approved:','an exact policy still applies a matching before count');
select is(pg_temp.acceptance(pg_temp.id('policy-equal')),'policy','stamped policy');
insert into drift_cases values('policy-diff',pg_temp.reading('taken',1,99,98));
select is(pg_temp.reason(pg_temp.id('policy-diff')),'needs_review:quantity_state_conflict',
  'but never drifts, even with drift on for the workspace');

-- An unchanged count is still a new baseline. Only the counted item is covered,
-- never its neighbours, and an older delayed take cannot undo that count.
select pg_temp.dismiss('policy-diff');
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select public.set_camera_autonomous_mode(true);
select public.commit_scan_count(current_setting('test.drift.room')::uuid,
  'item-count:'||current_setting('test.drift.soap')||':'||gen_random_uuid()::text,
  jsonb_build_array(jsonb_build_object('inventory_item_id',current_setting('test.drift.soap'),
    'counted_quantity',(select quantity_on_hand from inventory_items where id=current_setting('test.drift.soap')::uuid))));
reset role;
select pg_temp.camera_last_saw(now()-interval '5 hours');
select pg_temp.quiet_hands();
insert into drift_cases values('uncounted-neighbour',pg_temp.reading('taken',1,
  pg_temp.on_hand()+1,pg_temp.on_hand(),'bottle',now()-interval '30 seconds'));
select is(pg_temp.reason(pg_temp.id('uncounted-neighbour')),'approved:',
  'an unchanged count of the neighbouring item never supersedes this take');
select pg_temp.camera_last_saw(now()-interval '5 hours');
select set_config('test.drift.counted',pg_temp.on_hand()::text,true);
select set_config('test.drift.changes',(select count(*)::text from inventory_changes
  where inventory_item_id=current_setting('test.drift.item')::uuid),true);
select test_set_auth_uid(current_setting('test.drift.owner')::uuid);
select public.commit_scan_count(current_setting('test.drift.room')::uuid,
  'scan:'||gen_random_uuid()::text,
  jsonb_build_array(jsonb_build_object('inventory_item_id',current_setting('test.drift.item'),
    'counted_quantity',current_setting('test.drift.counted')::integer)));
reset role;
select is((select receipt->'counted_inventory_item_ids' from scan_commits
  where organization_id=current_setting('test.drift.org')::uuid and request_id like 'scan:%'),
  jsonb_build_array(current_setting('test.drift.item')),
  'the stored receipt names the unchanged item even without a special request id');
select is((select count(*)::text from inventory_changes
  where inventory_item_id=current_setting('test.drift.item')::uuid),current_setting('test.drift.changes'),
  'confirming the recorded count adds no artificial inventory change');
insert into drift_cases values('take-before-count',pg_temp.reading('taken',1,
  pg_temp.on_hand()+1,pg_temp.on_hand(),'bottle',now()-interval '20 seconds'));
select is(pg_temp.reason(pg_temp.id('take-before-count')),'needs_review:stock_changed_after_observation',
  'a delayed drift take cannot subtract again after an unchanged count');
select is(pg_temp.on_hand(),current_setting('test.drift.counted')::integer,
  'the human count remains authoritative');

select * from finish();
rollback;

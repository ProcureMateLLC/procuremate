-- Real competing sessions: retries, simultaneous sightings, manual additions
-- and an opt-out. Fixtures are committed for dblink and removed at the end.
\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select no_plan();
select set_config('request.jwt.claim.role','service_role',false);

create temp table races(name text primary key,result_id uuid,org_id uuid,owner_id uuid,room_id uuid);
create function pg_temp.new_intake_race(p_name text) returns void language plpgsql as $$
declare o uuid; u uuid; l uuid; r uuid; a uuid; c uuid; result_id uuid;
  box jsonb := '{"x":0.1,"y":0.1,"width":0.7,"height":0.8}';
begin
  select org_id,user_id into o,u from test_make_camera_org('intake-race-'||gen_random_uuid());
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Shelf') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop',gen_random_uuid()::text,'online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,needs_credentials,
    frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Shelf','rtsp','active',a,r,false,now(),u) returning id into c;
  insert into zones(organization_id,camera_id,label,bounding_box) values(o,c,'Inventory area',box);
  insert into org_settings(organization_id,key,value) values
    (o,'vision.auto_apply_enabled','true'),
    (o,'vision.semantic_accepted_policy',jsonb_build_object('mode','autonomous',
      'accepted_at',now()-interval '1 hour','accepted_by',u));
  insert into inference_results(organization_id,camera_id,agent_ref,source_room_id,captured_at,
    agent_request_id,summary,deltas,status,source_monitoring_box,monitoring_config_revision)
    values(o,c,a,r,clock_timestamp(),gen_random_uuid()::text,
      jsonb_build_object('contract','semantic-v1','event_type','product_change',
        'semantic',jsonb_build_object('product',jsonb_build_object('name',p_name,'brand','IntakeRace',
          'variant','','size','','package_type','bottle'),'quantity',1,'quantity_basis','package_count',
          'direction','added','model_id','sha256:'||repeat('d',64),'policy_id','sha256:'||repeat('e',64)),
        'catalog_selection',jsonb_build_object('contract','room-catalog-v1','status','not_on_list',
          'inventory_item_id',null,'snapshot_id',camera_attribution.room_product_catalog(o,r)->>'snapshot_id'),
        'observed_label',jsonb_build_object('visible_text','IntakeRace '||p_name,'identity_readable',true),
        'quantity_evidence',jsonb_build_object('kind','individual','packages_moved',1,'units_per_package',1,
          'label_text','','before',0,'after',1)),
      '[{"class_name":"new product","quantity":1,"quantity_basis":"package_count","unit_name":"bottle"}]',
      'pending',box,public.camera_monitoring_config_revision(r,box)) returning id into result_id;
  insert into races values(p_name,result_id,o,u,r);
end $$;
select pg_temp.new_intake_race(name) from unnest(array['Cedar','Willow','Oak','Maple']) name;
create temp table duplicate_result as
  select gen_random_uuid() as id;
insert into inference_results(id,organization_id,camera_id,agent_ref,source_room_id,captured_at,
  agent_request_id,summary,deltas,status,source_monitoring_box,monitoring_config_revision)
select d.id,r.organization_id,r.camera_id,r.agent_ref,r.source_room_id,r.captured_at,
  d.id::text,r.summary,r.deltas,'pending',r.source_monitoring_box,r.monitoring_config_revision
  from inference_results r cross join duplicate_result d where r.id=(select result_id from races where name='Cedar');

create temp table before_catalog as select coalesce(jsonb_agg(jsonb_build_object(
  'id',ci.id,'canonical_name',ci.canonical_name,'alt_names',ci.alt_names,'category',ci.category,
  'unit_of_measure',ci.unit_of_measure)),'[]') as snapshot from canonical_items ci where ci.vertical='other';
select extensions.dblink_connect(name,format('dbname=%L port=%s',current_database(),current_setting('port')))
  from unnest(array['intake_first','intake_replay','intake_second','intake_manual','intake_normalized']) name;
select extensions.dblink_exec(name,$$set request.jwt.claim.role=service_role; set statement_timeout='15s'$$)
  from unnest(array['intake_first','intake_replay','intake_second','intake_manual','intake_normalized']) name;

-- The camera wins; both a transport retry and another sighting must not add again.
-- A manual resolver holding a stale prefetched list must reuse the new canonical.
select extensions.dblink_exec('intake_first','begin');
select * from extensions.dblink('intake_first',format('select public.apply_inference_result(%L)',
  (select result_id from races where name='Cedar'))) as applied(result text);
select extensions.dblink_send_query('intake_replay',format('select public.apply_inference_result(%L)',
  (select result_id from races where name='Cedar')));
select extensions.dblink_send_query('intake_second',format('select public.apply_inference_result(%L)',
  (select id from duplicate_result)));
select extensions.dblink_send_query('intake_manual',
  $$select id from public.resolve_exact_canonical_product('IntakeRace Cedar',null,'other','other','each')$$);
select extensions.dblink_send_query('intake_normalized',format(
  'select id from public.resolve_exact_canonical_product(%L,null,%L,%L,%L,%L)',
  'IntakeRace Cedars','other','other','each',(select snapshot from before_catalog)));
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('intake_replay'),1,'the retry waits for the original transaction');
select is(extensions.dblink_is_busy('intake_second'),1,'a competing sighting waits for the inventory gate');
select is(extensions.dblink_is_busy('intake_manual'),1,'manual canonical creation waits for the camera catalog write');
select is(extensions.dblink_is_busy('intake_normalized'),1,'normalized manual creation also waits for the camera write');
select extensions.dblink_exec('intake_first','commit');
select * from extensions.dblink_get_result('intake_replay') as applied(result text);
select * from extensions.dblink_get_result('intake_replay') as done(result text);
select * from extensions.dblink_get_result('intake_second') as applied(result text);
select * from extensions.dblink_get_result('intake_second') as done(result text);
create temp table manual_canonical as
  select * from extensions.dblink_get_result('intake_manual') as resolved(id uuid);
select * from extensions.dblink_get_result('intake_manual') as done(id uuid);
select * from extensions.dblink_get_result('intake_normalized',false) as resolved(id uuid);
select matches(extensions.dblink_error_message('intake_normalized'),'catalog changed during product resolution',
  'the normalized manual miss must reload and rerun its existing matcher');
select * from extensions.dblink_get_result('intake_normalized',false) as done(id uuid);
select is((select count(*)::integer from canonical_items where canonical_name='IntakeRace Cedars'),0,
  'the stale normalized manual miss creates no duplicate');
select is((select count(*)::integer from canonical_items where canonical_name='IntakeRace Cedar'),1,
  'simultaneous camera and manual resolution create one canonical');
select is((select count(*)::integer from inventory_items where organization_id=(select org_id from races where name='Cedar')),1,
  'two sightings and a retry create one room row');
select is((select quantity_on_hand from inventory_items where organization_id=(select org_id from races where name='Cedar')),1,
  'the initial stock is counted once');
select is((select count(*)::integer from inventory_changes where organization_id=(select org_id from races where name='Cedar')),1,
  'only one initial-stock ledger entry exists');
select is((select canonical_item_id from inventory_items where organization_id=(select org_id from races where name='Cedar')),
  (select id from manual_canonical),'the manual resolver receives the camera-created product');
select is((select status from inference_results where id=(select id from duplicate_result)),'needs_review',
  'the second sighting with the old empty catalog stays in Review');

-- Reverse canonical race: a manual product registration commits while the
-- camera waits. The camera may stock that exact, compatible product once.
select extensions.dblink_exec('intake_manual','begin');
create temp table manual_first_canonical as select * from extensions.dblink('intake_manual',
  $$select id from public.resolve_exact_canonical_product('IntakeRace Willow',null,'other','supplies','bottle')$$)
  as resolved(id uuid);
select extensions.dblink_send_query('intake_second',format('select public.apply_inference_result(%L)',
  (select result_id from races where name='Willow')));
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('intake_second'),1,'the camera waits for an in-flight manual canonical registration');
select extensions.dblink_exec('intake_manual','commit');
select * from extensions.dblink_get_result('intake_second') as applied(result text);
select * from extensions.dblink_get_result('intake_second') as done(result text);
select is((select count(*)::integer from canonical_items where canonical_name='IntakeRace Willow'),1,
  'manual-first canonical registration is not duplicated');
select is((select canonical_item_id from inventory_items where organization_id=(select org_id from races where name='Willow')),
  (select id from manual_first_canonical),'the camera uses the manual-first canonical');
select is((select quantity_on_hand from inventory_items where organization_id=(select org_id from races where name='Willow')),1,
  'the camera records the one observed bottle');

-- A manual room add wins: its explicit count is never merged with this old
-- observation of an unlisted item.
create temp table hand_product as select id from public.resolve_exact_canonical_product(
  'IntakeRace Oak',null,'other','supplies','bottle');
select extensions.dblink_exec('intake_manual',format(
  'set request.jwt.claim.role=authenticated; set request.jwt.claim.sub=%L; begin',
  (select owner_id from races where name='Oak')));
select * from extensions.dblink('intake_manual',format(
  'select public.create_inventory_item(%L,%L,5,%L,null,%L)',(select id from hand_product),
  'IntakeRace Oak','manual',(select room_id from races where name='Oak'))) as added(id uuid);
select extensions.dblink_send_query('intake_second',format('select public.apply_inference_result(%L)',
  (select result_id from races where name='Oak')));
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('intake_second'),1,'the camera waits for the manual room addition');
select extensions.dblink_exec('intake_manual','commit');
select * from extensions.dblink_get_result('intake_second') as applied(result text);
select * from extensions.dblink_get_result('intake_second') as done(result text);
select is((select count(*)::integer from inventory_items where organization_id=(select org_id from races where name='Oak')),1,
  'the camera does not create beside a manual room row');
select is((select quantity_on_hand from inventory_items where organization_id=(select org_id from races where name='Oak')),5,
  'the explicit manual count is preserved');
select is((select status from inference_results where id=(select result_id from races where name='Oak')),'needs_review',
  'the old unlisted observation remains reviewable');
select is((select count(*)::integer from inventory_changes where inference_result_id=(select result_id from races where name='Oak')),0,
  'the held observation writes no camera ledger entry');

-- An owner turning off automatic mode wins before a new-product transaction.
select extensions.dblink_exec('intake_manual',format('set request.jwt.claim.sub=%L; begin',
  (select owner_id from races where name='Maple')));
select * from extensions.dblink('intake_manual',
  'select public.set_camera_autonomous_mode(false)') as disabled(result jsonb);
select extensions.dblink_send_query('intake_second',format('select public.apply_inference_result(%L)',
  (select result_id from races where name='Maple')));
select pg_sleep(0.1);
select is(extensions.dblink_is_busy('intake_second'),1,'new-product intake waits for an in-flight opt-out');
select extensions.dblink_exec('intake_manual','commit');
select * from extensions.dblink_get_result('intake_second') as applied(result text);
select * from extensions.dblink_get_result('intake_second') as done(result text);
select is((select count(*)::integer from inventory_items where organization_id=(select org_id from races where name='Maple')),0,
  'an opt-out that commits first prevents new room stock');
select is((select count(*)::integer from canonical_items where canonical_name='IntakeRace Maple'),0,
  'the opted-out observation creates no shared product');
select is((select status from inference_results where id=(select result_id from races where name='Maple')),'needs_review',
  'the opted-out observation still offers Review');

select extensions.dblink_disconnect(name)
  from unnest(array['intake_first','intake_replay','intake_second','intake_manual','intake_normalized']) name;
create temp table created_products as select distinct canonical_item_id as id from inventory_items
  where organization_id in(select org_id from races);
delete from inference_results where organization_id in(select org_id from races);
delete from organizations where id in(select org_id from races);
delete from canonical_items where id in(select id from created_products);
delete from auth.users where id in(select owner_id from races);
select * from finish();

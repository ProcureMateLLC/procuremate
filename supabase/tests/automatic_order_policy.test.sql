begin;
\ir setup.sql
select no_plan();
create temp table ap_orgs as select 'a' name,* from test_make_org('ap-a') union all select 'b',* from test_make_org('ap-b') union all select 'staff',* from test_make_org('ap-staff');
update public.users set role='staff',organization_id=(select org_id from ap_orgs where name='a') where id=(select user_id from ap_orgs where name='staff');
create temp table ap_resources(name text,item_id uuid,room_id uuid,location_id uuid,connection_id uuid);
do $$ declare o record; l uuid;r uuid;i uuid;c uuid; begin
 for o in select * from ap_orgs where name in ('a','b') loop
  insert into public.locations(organization_id,name,address_line1,city,state,postal_code,phone)
   values(o.org_id,'Fixture building','1 Fixture St','Test','NY','10001','5555555555') returning id into l;
  insert into public.rooms(organization_id,location_id,name) values(o.org_id,l,'Fixture room') returning id into r;
  insert into public.inventory_items(organization_id,room_id,display_name,unit) values(o.org_id,r,'Fixture exact cable','each') returning id into i;
  insert into public.retailer_connections(organization_id,provider,retailer,external_ref,status) values(o.org_id,'zinc','amazon','fixture-'||o.name,'active') returning id into c;
  insert into ap_resources values(o.name,i,r,l,c);
 end loop;
end $$;
grant select on ap_orgs,ap_resources to authenticated;
create function pg_temp.ap_config(n text default 'a') returns jsonb language sql as $$
 select jsonb_build_object('version','automatic-policy-v1','currency','USD','exponent',2,'perOrderLimitMinor','3000','periodLimitMinor','10000',
  'timezone','America/New_York','reset','calendar_month','maxOrdersPerPeriod',3,'cooldownSeconds',3600,'maxStockAgeSeconds',3600,
  'maxQuoteAgeSeconds',3600,'maxAuthorityAgeSeconds',60,'maxExposureAgeSeconds',30,
  'rules',jsonb_build_array(jsonb_build_object('inventoryItemId',item_id,'productId',item_id,'roomId',room_id,'variant','2m-black','baseUnit','each',
   'condition','new','thresholdUnits','5','targetUnits','15','maxPacks','2','allowedSellerIds',jsonb_build_array('fixture-seller'),
   'payerConnectionId',connection_id,'destinationId',location_id))) from ap_resources where name=n
$$;
select ok(not has_table_privilege('authenticated','public.automatic_order_policies','insert'),'no direct insert');
select ok(not has_table_privilege('authenticated','public.automatic_order_policies','update'),'no direct enable/edit');
select ok(not has_table_privilege('authenticated','public.automatic_order_policies','delete'),'no erase of current authority');
select ok(not has_function_privilege('anon','public.mutate_automatic_policy_v1(integer,jsonb)','execute'),'anonymous cannot mutate');
select ok(not has_function_privilege('service_role','public.mutate_automatic_policy_v1(integer,jsonb)','execute'),'background service cannot authorize');
select ok(not has_function_privilege('authenticated','public.automatic_policy_bindings_v1(uuid,jsonb)','execute'),'private binding/credential read has no client grant');
select test_set_auth_uid((select user_id from ap_orgs where name='a'));
select is((select count(*) from public.automatic_order_policies),0::bigint,'no default policies');
select is((public.mutate_automatic_policy_v1(0,jsonb_build_object('action','save','config',pg_temp.ap_config()))).mode,'off','save starts OFF');
select is((select revision from public.automatic_order_policies),1,'first saved version');
select ok((select authorized_by is null and authorized_at is null from public.automatic_order_policies),'save grants no consent');
select throws_ok($$select public.mutate_automatic_policy_v1(1,'{"action":"enable","mode":"automatic"}')$$,'22023',null,'no implicit consent');
select throws_ok($$select public.mutate_automatic_policy_v1(1,'{"action":"enable","mode":"automatic","consent":true,"source":"email"}')$$,'22023',null,'no untrusted fields');
select is((public.mutate_automatic_policy_v1(1,'{"action":"enable","mode":"automatic","consent":true}')).mode,'automatic','operator explicitly enables');
select ok((select authorized_by=(select user_id from ap_orgs where name='a') and authorized_at is not null from public.automatic_order_policies),'actor and consent time persisted');
select throws_ok($$select public.mutate_automatic_policy_v1(1,'{"action":"pause"}')$$,'PT409',null,'stale edit cannot overwrite approval or trigger transport retries');
select is((select revision from public.automatic_order_policies),2,'stale conflict leaves current authority unchanged');
select is((public.mutate_automatic_policy_v1(2,jsonb_build_object('action','save','config',pg_temp.ap_config()||'{"perOrderLimitMinor":"4000"}'))).mode,'off','edit revokes old approval');
select is((select revision from public.automatic_order_policies),3,'edit versions authority');
select is((public.mutate_automatic_policy_v1(3,'{"action":"enable","mode":"recommend","consent":true}')).mode,'recommend','recommend explicit consent');
select is((public.mutate_automatic_policy_v1(4,'{"action":"pause"}')).mode,'off','pause removes authority');
select throws_ok($$select public.mutate_automatic_policy_v1(5,jsonb_build_object('action','save','config',pg_temp.ap_config('b')))$$,'22023',null,'foreign product/room/account/address denied');
select throws_ok($$select public.mutate_automatic_policy_v1(5,jsonb_build_object('action','save','config',pg_temp.ap_config()||'{"perOrderLimitMinor":-1}'))$$,'22023',null,'no numeric or negative money');
select throws_ok($$select public.mutate_automatic_policy_v1(5,jsonb_build_object('action','save','config',pg_temp.ap_config()||'{"periodLimitMinor":"1"}'))$$,'22023',null,'per-order cannot exceed period');
select throws_ok($$select public.mutate_automatic_policy_v1(5,jsonb_build_object('action','save','config',pg_temp.ap_config()||'{"timezone":"unknown"}'))$$,'22023',null,'unknown timezone denied');
select throws_ok($$select public.mutate_automatic_policy_v1(5,jsonb_build_object('action','save','config',pg_temp.ap_config()||'{"rules":[]}'))$$,'22023',null,'no unbounded product scope');
select test_set_auth_uid((select user_id from ap_orgs where name='b'));
select is((select count(*) from public.automatic_order_policies),0::bigint,'tenant isolation');
select test_set_auth_uid((select user_id from ap_orgs where name='staff'));
select is((select count(*) from public.automatic_order_policies),0::bigint,'staff cannot read private policies');
select throws_ok($$select public.mutate_automatic_policy_v1(5,'{"action":"pause"}')$$,'42501',null,'staff cannot mutate');
set local role postgres;
select is((select count(*) from public.audit_log where target_type='automatic_order_policy' and organization_id=(select org_id from ap_orgs where name='a')),5::bigint,'every successful change has atomic audit');
select is((select metadata->>'operation' from public.audit_log where target_type='automatic_order_policy' and organization_id=(select org_id from ap_orgs where name='a') and metadata->'after'->>'revision'='2'),'enable','audit records explicit enable');
select is((select metadata->'before'->>'mode' from public.audit_log where target_type='automatic_order_policy' and organization_id=(select org_id from ap_orgs where name='a') and metadata->'after'->>'revision'='3'),'automatic','old approval preserved in audit');
update public.locations set address_line1='Changed address' where id=(select location_id from ap_resources where name='a');
select test_set_auth_uid((select user_id from ap_orgs where name='a'));
select throws_ok($$select public.mutate_automatic_policy_v1(5,'{"action":"enable","mode":"automatic","consent":true}')$$,'PT409',null,'address edit requires fresh review without transport retries');
select is((public.mutate_automatic_policy_v1(5,'{"action":"pause"}')).mode,'off','pause works even after bound resources change');
set local role postgres;
update public.users set removed_at=now() where id=(select user_id from ap_orgs where name='a');
select test_set_auth_uid((select user_id from ap_orgs where name='a'));
select is((select count(*) from public.automatic_order_policies),0::bigint,'removed operator loses read');
select throws_ok($$select public.mutate_automatic_policy_v1(6,'{"action":"pause"}')$$,'42501',null,'removed operator loses write');
select * from finish();
rollback;

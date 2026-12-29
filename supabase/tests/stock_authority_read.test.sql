begin;
\ir setup.sql
select no_plan();
create temp table read_orgs as select 'a' name,* from test_make_org('authority-read-a') union all
 select 'b',* from test_make_org('authority-read-b') union all select 'staff',* from test_make_org('authority-read-staff');
update public.users set role='staff',organization_id=(select org_id from read_orgs where name='a') where id=(select user_id from read_orgs where name='staff');
grant select on read_orgs to authenticated;
create temp table read_ids(name text primary key,id uuid);
grant select on read_ids to authenticated;
with x as (insert into public.canonical_items(canonical_name,vertical,category) values('Authority read bottle','other','other') returning id)
 insert into read_ids select 'product',id from x;
with x as (insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand,room_id)
 select org_id,(select id from read_ids where name='product'),'Bottle','bottle',5,public.ensure_unassigned_room(org_id) from read_orgs where name='a' returning id)
 insert into read_ids select 'item',id from x;
with x as (insert into public.source_connections(organization_id,operator_id,provider,purpose,account_key,consent,own_analytics,status,last_success_at)
 select org_id,user_id,'clover','pos','LOCAL-PRIVATE-MERCHANT','{"version":"source-rights-v1"}',true,'active',clock_timestamp() from read_orgs where name='a' returning id)
 insert into read_ids select 'connection',id from x;
insert into public.pos_product_mappings(connection_id,catalog_id,variant_key,inventory_item_id,organization_id,from_unit,to_unit,numerator,denominator,verified_by,evidence)
 select c.id,'bottle','500ml',i.id,i.organization_id,'bottle','bottle',1,1,c.operator_id,'verified bottle' from public.source_connections c join public.inventory_items i on i.organization_id=c.organization_id
 where c.id=(select id from read_ids where name='connection');
insert into public.stock_authorities(inventory_item_id,organization_id,product_id,room_id,connection_id,mode,state,unit,mapping_version,anchor_at,anchor_quantity,anchor_watermark,anchor_evidence,verified_by)
 select i.id,i.organization_id,i.canonical_item_id,i.room_id,m.connection_id,'movement_derived','live',i.unit,m.version,'2026-10-20',30,'private-cutoff',gen_random_uuid(),m.verified_by
 from public.inventory_items i join public.pos_product_mappings m on m.inventory_item_id=i.id where i.id=(select id from read_ids where name='item');
select ok(not has_table_privilege('anon','public.stock_authority_health_v1','select'),'anonymous cannot read authority');
select ok(not has_table_privilege('service_role','public.stock_authority_health_v1','select'),'view is not a worker or public tenant bypass');
select ok(not has_table_privilege('authenticated','public.stock_authority_health_v1','update'),'read projection grants no writes');
select ok(not has_table_privilege('authenticated','public.source_connections','select'),'stock read does not grant private source access');
select ok(not has_table_privilege('authenticated','public.source_credentials','select'),'credentials stay private');
select is((select count(*) from information_schema.columns where table_schema='public' and table_name='stock_authority_health_v1'
 and column_name in ('account_key','consent','payload','envelope','lease_token','anchor_watermark')),0::bigint,'no account, payload, lease or credential fields');
select test_set_auth_uid((select user_id from read_orgs where name='a'));
select is((select count(*) from public.stock_authority_health_v1),1::bigint,'owner sees own actual authority');
select is((select quantity from public.stock_authority_health_v1),5,'read uses current stock, not the old opening count');
select ok((select mapping_current and source_authorized and not has_pending and not has_review from public.stock_authority_health_v1),'healthy persisted source and mapping qualify');
reset role;
select test_set_auth_uid((select user_id from read_orgs where name='staff'));
select is((select count(*) from public.stock_authority_health_v1),1::bigint,'staff can read stock health without credentials or write capability');
reset role;
select test_set_auth_uid((select user_id from read_orgs where name='b'));
select is((select count(*) from public.stock_authority_health_v1),0::bigint,'foreign tenant sees no authority even without a client filter');
reset role;
insert into public.source_intake(organization_id,connection_id,object_id,revision,payload,payload_hash)
 select organization_id,id,'local-sale','1','{}','local-test' from public.source_connections where id=(select id from read_ids where name='connection');
select test_set_auth_uid((select user_id from read_orgs where name='a'));
select ok((select has_pending from public.stock_authority_health_v1),'accepted but unprocessed source prevents a ready count');
reset role;
update public.source_intake set state='review' where connection_id=(select id from read_ids where name='connection');
update public.source_connections set status='paused',own_analytics=false where id=(select id from read_ids where name='connection');
select test_set_auth_uid((select user_id from read_orgs where name='a'));
select ok((select has_review and not has_pending and not source_authorized and connection_status='paused' from public.stock_authority_health_v1),'review, revoked rights and pause are visible');
reset role;
update public.source_connections set status='active',own_analytics=true where id=(select id from read_ids where name='connection');
update public.users set removed_at=now() where id=(select user_id from read_orgs where name='a');
select test_set_auth_uid((select user_id from read_orgs where name='staff'));
select ok((select not source_authorized from public.stock_authority_health_v1),'removed connection operator cannot certify source health');
reset role;
select test_set_auth_uid((select user_id from read_orgs where name='a'));
select is((select count(*) from public.stock_authority_health_v1),0::bigint,'removed reader has no rows');
reset role;
update public.organizations set deleted_at=now() where id=(select org_id from read_orgs where name='a');
select test_set_auth_uid((select user_id from read_orgs where name='staff'));
select is((select count(*) from public.stock_authority_health_v1),0::bigint,'deleted tenant has no rows');
reset role;
select * from finish();
rollback;

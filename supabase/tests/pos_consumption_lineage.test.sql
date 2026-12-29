begin;
\ir setup.sql
select no_plan();
create temp table stock_orgs as select 'a' name,* from test_make_org('pos-consumption-a') union all select 'b',* from test_make_org('pos-consumption-b') union all select 'staff',* from test_make_org('pos-consumption-staff');
update public.users set role='staff',organization_id=(select org_id from stock_orgs where name='a') where id=(select user_id from stock_orgs where name='staff');
create temp table stock_values(name text primary key,value jsonb);
grant all on stock_values to authenticated,service_role;
grant select on stock_orgs to authenticated,service_role;
with x as (
 insert into public.canonical_items(canonical_name,vertical,category) values('Authority bottles','other','other') returning id
) insert into stock_values select 'product',to_jsonb(id) from x;
with x as (
 insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand,room_id)
 select org_id,(select (value#>>'{}')::uuid from stock_values where name='product'),'Bottles','bottle',30,public.ensure_unassigned_room(org_id) from stock_orgs where name='a' returning id
) insert into stock_values select 'item',to_jsonb(id) from x;
create function pg_temp.v(n text) returns uuid language sql as $$ select (value#>>'{}')::uuid from stock_values where name=n $$;
create function pg_temp.token() returns uuid language sql as $$select (value->>'token')::uuid from stock_values where name='lease'$$;
create function pg_temp.service() returns void language plpgsql as $$begin
 perform set_config('request.jwt.claim.sub','',true); perform set_config('request.jwt.claims','{"role":"service_role"}',true); execute 'set local role service_role';
end $$;
create function pg_temp.command(action text,quantity text default '30',asof text default '2026-10-20T00:00:00Z') returns jsonb language sql as $$
 select jsonb_build_object('requestId',gen_random_uuid(),'connectionId',pg_temp.v('connection'),'itemId',pg_temp.v('item'),'mode','movement_derived','action',action,
 'quantity',quantity,'asOf',asof,'watermark','verified-source-cutoff','evidence','Human full-pool count verified in disposable fixture')
$$;
create function pg_temp.snapshot(obj text,quantity text,revision text default '1',kind text default 'sale',at_time text default '2026-10-21T00:00:00Z') returns jsonb language sql as $$
 select jsonb_build_object('version','pos-shadow-v1','objectId',obj,'kind',kind,'state','active','revision',jsonb_build_object('id',revision,'sequence',revision),
 'occurredAt',at_time,'businessDate','2026-10-21','transformVersion','local-fixture-v1','amount',null,
 'eligibility',jsonb_build_object('ownAnalytics',true,'ownPersonalization',false,'crossOrg',false,'modelTraining',false),
 'lines',jsonb_build_array(jsonb_build_object('id','line1','catalogItemId','bottles','variantKey','500ml','label','500ml bottles','quantity',quantity,'unit','bottle','unsupported',null,'mapping',null,'authority',null)))
$$;
create function pg_temp.process(s jsonb) returns jsonb language plpgsql as $$
declare accepted jsonb; claimed jsonb; id uuid;
begin
 accepted:=public.source_accept_page_v1(pg_temp.v('connection'),pg_temp.token(),
   (select (value#>>'{}')::bigint from stock_values where name='checkpoint'),'{}',jsonb_build_array(jsonb_build_object(
   'objectId',(s->>'kind')||':'||(s->>'objectId'),'revision',s->'revision'->>'id','deliveryId',gen_random_uuid(),
   'effectiveAt',s->>'occurredAt','payload',s)));
 update stock_values set value=accepted->'checkpointVersion' where name='checkpoint';
 id:=(accepted->'intakeIds'->>0)::uuid;
 claimed:=public.source_claim_v1(pg_temp.v('connection'),pg_temp.token());
 insert into stock_values values('last',to_jsonb(id)) on conflict(name) do update set value=excluded.value;
 return public.commit_pos_source_v1(pg_temp.v('connection'),pg_temp.token(),id);
end $$;

select ok(not has_table_privilege('anon','public.pos_consumption_evidence_v1','select'),'anonymous cannot read POS history');
select ok(not has_table_privilege('authenticated','public.pos_consumption_evidence_v1','update'),'count projection has no user write grant');
select ok(not has_table_privilege('service_role','public.pos_consumption_evidence_v1','insert'),'worker projection is read only');
select ok(not has_table_privilege('authenticated','public.source_intake','select'),'raw intake remains private');
select ok(not has_table_privilege('authenticated','public.source_credentials','select'),'credentials remain private');
select ok(not has_function_privilege('authenticated','stock_authority.write_change(uuid,integer,public.inventory_change_source_t,timestamptz,jsonb,uuid)','execute'),'users cannot mint effect lineage');
select ok(not has_function_privilege('service_role','stock_authority.write_change(uuid,integer,public.inventory_change_source_t,timestamptz,jsonb,uuid)','execute'),'workers cannot bypass claimed source transaction');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
insert into stock_values values('connection',to_jsonb(public.source_connection_create_v1('{"provider":"clover","purpose":"pos","accountKey":"synthetic-history-only","consent":{"version":"source-rights-v1","selected":true},"ownAnalytics":true,"ownPersonalization":false}')));
reset role;
update public.source_connections set status='active' where id=pg_temp.v('connection');
select pg_temp.service();
insert into stock_values values('lease',public.source_worker_lease_v1(pg_temp.v('connection'),'clover')),('checkpoint','0');
select lives_ok($$select pg_temp.process(pg_temp.snapshot('OLD','2','1','sale','2026-09-01T00:00:00Z')||'{"amount":{"amountMinor":"12345","currency":"USD","exponent":2}}')$$,'actual intake retains unmapped history');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is((select count(*) from public.pos_consumption_evidence_v1),1::bigint,'owner sees actual receipted history');
select is((select snapshot->'lines'->0->'mapping' from public.pos_consumption_evidence_v1),'null'::jsonb,'unknown conversion is preserved');
select is((select snapshot->'amount' from public.pos_consumption_evidence_v1),'null'::jsonb,'merchant revenue is not exposed to stock analytics');
select lives_ok($$select public.set_pos_product_mapping_v1(jsonb_build_object('connectionId',pg_temp.v('connection'),'itemId',pg_temp.v('item'),'catalogId','bottles','variantKey','500ml','fromUnit','bottle','numerator','1','denominator','1','evidence','Verified exact 500ml bottle and one-to-one units'))$$,'real operator verifies the unresolved product');
select is((select snapshot->'lines'->0->'mapping'->>'inventoryItemId' from public.pos_consumption_evidence_v1),pg_temp.v('item')::text,'verified exact mapping hydrates previously unresolved history');
select is((select snapshot->'lines'->0->'authority' from public.pos_consumption_evidence_v1),'null'::jsonb,'stock watermark is not part of analytics identity');
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),30,'reading or mapping history never changes opening stock');
reset role;
savepoint before_changed_identity;
select pg_temp.service();
select pg_temp.process(pg_temp.snapshot('OLD','3','2','sale','2026-09-01T00:00:00Z'));
reset role;
update public.inventory_items set unit='case' where id=pg_temp.v('item');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is((select count(*) from public.pos_consumption_evidence_v1 where snapshot->'lines'->0->'mapping'<>'null'::jsonb),0::bigint,'changed current stock units cannot consume old bottle mappings as cases');
reset role;
rollback to savepoint before_changed_identity;
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select throws_ok($$update public.inventory_changes set source_intake_id=pg_temp.v('last')$$,'42501',null,'direct user metadata update remains denied');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='staff'));
select is((select count(*) from public.pos_consumption_evidence_v1),1::bigint,'staff can read count-only historical facts');
select is((select count(*) from public.pos_shadow_observations),0::bigint,'staff cannot read raw merchant snapshots');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='b'));
select is((select count(*) from public.pos_consumption_evidence_v1),0::bigint,'foreign tenant cannot read history without a client filter');
reset role;
-- Unbound legacy observations cannot become analytics, even when their object
-- looks valid. Only the atomic source receipt can link accepted observations.
insert into public.pos_shadow_observations(organization_id,provider,connection_id,source_receipt_id,object_kind,object_id,revision_id,snapshot)
 select organization_id,provider,connection_id,gen_random_uuid(),object_kind,'UNRECEIPTED',revision_id,jsonb_set(snapshot,'{objectId}','"UNRECEIPTED"')
 from public.pos_shadow_observations where source_receipt_id=pg_temp.v('last');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is((select count(*) from public.pos_consumption_evidence_v1),1::bigint,'unreceipted observations are excluded');
reset role;
update public.source_connections set own_analytics=false where id=pg_temp.v('connection');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is((select snapshot->'eligibility'->'ownAnalytics' from public.pos_consumption_evidence_v1),'false'::jsonb,'current source-right withdrawal invalidates historical analytics');
reset role;
select pg_temp.service();
select is((select snapshot->'eligibility'->'ownAnalytics' from public.pos_consumption_evidence_v1 where connection_id=pg_temp.v('connection')),'false'::jsonb,'trusted sweeps cannot bypass source rights');
reset role;
update public.source_connections set own_analytics=true where id=pg_temp.v('connection');
select pg_temp.service();
select lives_ok($$select pg_temp.process(jsonb_set(pg_temp.snapshot('RESTRICTED','9'),'{eligibility,ownAnalytics}','false'))$$,'restricted original is retained for revision safety');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is((select count(*) from public.pos_consumption_evidence_v1 where snapshot->'eligibility'->'ownAnalytics'='false'::jsonb),1::bigint,'restoring current rights does not approve a restricted original');
select lives_ok($$select public.control_stock_authority_v1(pg_temp.command('activate'))$$,'isolated complete count activates protected stock');
reset role;
select pg_temp.service();
select lives_ok($$select pg_temp.process(pg_temp.snapshot('SALE25','25'))$$,'actual source and final stock transaction remain integrated');
reset role;
select is((select quantity_on_hand from public.inventory_items where id=pg_temp.v('item')),5,'physical sale still deducts exactly 25');
select is((select count(*) from public.inventory_changes where source_intake_id=pg_temp.v('last') and not consumption_eligible and consumption_subtype='sale'),1::bigint,'actual POS effect has protected lineage and is not counted twice');
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select lives_ok($$select public.control_stock_authority_v1(pg_temp.command('non_sale','2','2026-10-22T00:00:00Z')||'{"kind":"waste","independentRemoval":true,"evidence":"Two broken bottles separately witnessed"}')$$,'independent waste uses existing protected operator transaction');
select is((select count(*) from public.inventory_changes where source_intake_id is null and consumption_eligible and consumption_subtype='waste'),1::bigint,'distinct physical waste remains eligible consumption');
reset role;
update public.users set removed_at=now() where id=(select user_id from stock_orgs where name='a');
select test_set_auth_uid((select user_id from stock_orgs where name='staff'));
select is((select count(*) from public.pos_consumption_evidence_v1 where snapshot->'eligibility'->'ownAnalytics'='true'::jsonb),0::bigint,'removed source operator cannot authorize analytics');
reset role;
select test_set_auth_uid((select user_id from stock_orgs where name='a'));
select is((select count(*) from public.pos_consumption_evidence_v1),0::bigint,'removed reader has no evidence access');
reset role;
update public.organizations set deleted_at=now() where id=(select org_id from stock_orgs where name='a');
select pg_temp.service();
select is((select count(*) from public.pos_consumption_evidence_v1 where connection_id=pg_temp.v('connection')),0::bigint,'deleted tenant is unavailable even to analytics sweeps');
reset role;
select * from finish();
rollback;

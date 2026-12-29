begin;
\ir setup.sql
\ir fixtures/purchasing-evidence-input.sql
select no_plan();
set local statement_timeout='10s';
create temp table repeat_orgs as select 'a' name,* from test_make_org('repeat-a') union all
 select 'b',* from test_make_org('repeat-b') union all select 'staff',* from test_make_org('repeat-staff') union all
 select 'other',* from test_make_org('repeat-other');
update public.users set organization_id=(select org_id from repeat_orgs where name='a'),role='staff'
 where id=(select user_id from repeat_orgs where name='staff');
update public.users set organization_id=(select org_id from repeat_orgs where name='a')
 where id=(select user_id from repeat_orgs where name='other');
create temp table repeat_items as with products as (
 insert into public.canonical_items(canonical_name,vertical,category,unit_of_measure)
 values('Repeat exact product','other','consumable','each') returning id
), items as (
 insert into public.inventory_items(organization_id,canonical_item_id,display_name,unit,quantity_on_hand)
 select org_id,p.id,'Repeat exact product','each',20 from repeat_orgs cross join products p where name in ('a','b')
 returning id,organization_id,canonical_item_id,room_id
) select * from items;
create temp table repeat_receipts(name text,receipt jsonb);
grant select on repeat_orgs,repeat_items to authenticated;
grant all on repeat_receipts to authenticated;
create function pg_temp.repeat_request() returns jsonb language sql as $$
 select '{"start":"0001-01-01","end":"2026-10-27","timezone":"UTC","dateBasis":"purchase_business_date","amountBasis":"gross","currencyMode":"group_original","pageSize":1,"cursor":null,"filters":{"roomIds":null,"buildingIds":null,"productIds":null,"supplier":null,"category":null,"buyerId":null,"buyerScope":"all","currency":null}}'::jsonb
$$;
create function pg_temp.repeat_read() returns jsonb language sql as $$
 select public.load_repeat_purchases_v1(public.current_organization_id(),pg_temp.repeat_request())
$$;
create function pg_temp.repeat_input(p_object text,p_permission boolean default true) returns jsonb language sql as $$
 select jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.purchase_input(p_object),'{eligibility,ownPersonalization}',to_jsonb(p_permission)),
 '{facts,0,inventoryItemId}',to_jsonb(id)),'{facts,0,quantity}','"4"'),'{facts,0,unit}','"each"'),'{facts,0,mapping}',
 '{"supplier":"Vendor","listingId":"repeat-exact","variant":"exact","listingUnit":"each","trackingUnit":"each","numerator":"1","denominator":"1"}')
 from repeat_items where organization_id=public.current_organization_id()
$$;
select ok(not has_function_privilege('anon','public.load_repeat_purchases_v1(uuid,jsonb)','execute'),'anonymous cannot read repeat history');
select ok(not has_function_privilege('service_role','public.load_repeat_purchases_v1(uuid,jsonb)','execute'),'service role cannot impersonate a reader');
select ok(not has_table_privilege('authenticated','public.repeat_purchase_preferences','insert'),'no direct preference writer');
select test_set_auth_uid((select user_id from repeat_orgs where name='a'));
select is(pg_temp.repeat_read()->'facts','[]'::jsonb,'no fabricated history');
insert into repeat_receipts select 'blocked',public.post_purchase_evidence_v1(pg_temp.repeat_input('blocked',false));
select is(pg_temp.repeat_read()->'facts','[]'::jsonb,'analytics permission is not personalization permission');
insert into repeat_receipts select 'purchase-'||n,public.post_purchase_evidence_v1(pg_temp.repeat_input('purchase-'||n)) from generate_series(1,1051) n;
reset role;
analyze public.spend_events;
analyze public.purchase_evidence;
analyze public.purchase_source_claims;
analyze public.spend_evidence_allocations;
select test_set_auth_uid((select user_id from repeat_orgs where name='a'));
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1051,'complete purpose-eligible history exceeds fifty and PostgREST thousand-row cap');
select is((pg_temp.repeat_read()#>>'{facts,0,buyerId}'),null::text,'uploader never becomes buyer');
select throws_ok($$select public.load_repeat_purchases_v1((select org_id from repeat_orgs where name='b'),pg_temp.repeat_request())$$,
 '42501','forbidden: Spend scope unavailable','cross-tenant scope rejected');
select throws_ok($$select public.load_repeat_purchases_v1(public.current_organization_id(),jsonb_set(pg_temp.repeat_request(),'{filters,roomIds}',jsonb_build_array((select room_id from repeat_items where organization_id=(select org_id from repeat_orgs where name='b')))))$$,
 '42501','forbidden: Spend filter unavailable','foreign room filter rejected');
select is(public.load_repeat_purchases_v1(public.current_organization_id(),jsonb_set(jsonb_set(pg_temp.repeat_request(),'{filters,buyerScope}','"buyer"'),'{filters,buyerId}',to_jsonb(auth.uid())))->'facts','[]'::jsonb,'personal scope excludes unknown buyer team history');
select is(public.set_repeat_preference_v1((select canonical_item_id from repeat_items limit 1),'pinned')->>'preference','pinned','owner can pin own product');
select is(public.set_repeat_preference_v1((select canonical_item_id from repeat_items limit 1),'pinned')->>'preference','pinned','preference replay is idempotent');
select is((select count(*) from public.repeat_purchase_preferences),1::bigint,'retry leaves one own preference');
select is(pg_temp.repeat_read()#>>'{preferences,0,preference}','pinned','read includes current user preference');
select is(public.set_repeat_preference_v1((select canonical_item_id from repeat_items limit 1),'hidden')->>'preference','hidden','hide replaces pin');
select is(public.set_repeat_preference_v1((select canonical_item_id from repeat_items limit 1),'normal')->>'preference','normal','restore clears hide');
select throws_ok($$select public.set_repeat_preference_v1((select canonical_item_id from repeat_items limit 1),'popular')$$,'22023','invalid: Repeat preference','unknown preferences rejected');
select test_set_auth_uid((select user_id from repeat_orgs where name='other'));
select is((select count(*) from public.repeat_purchase_preferences),0::bigint,'another manager cannot read own-user settings');
select is(pg_temp.repeat_read()->'preferences','[]'::jsonb,'RPC does not expose another manager settings');
select test_set_auth_uid((select user_id from repeat_orgs where name='staff'));
select throws_ok($$select public.set_repeat_preference_v1((select canonical_item_id from repeat_items limit 1),'pinned')$$,'42501','forbidden: Repeat preferences unavailable','staff cannot write purchasing settings');
select test_set_auth_uid((select user_id from repeat_orgs where name='b'));
select is(pg_temp.repeat_read()->'facts','[]'::jsonb,'same global product does not leak another tenant purchases');
select is((select count(*) from public.repeat_purchase_preferences),0::bigint,'tenant RLS isolates preferences');
select test_set_auth_uid((select user_id from repeat_orgs where name='a'));
insert into repeat_receipts select 'credit',public.post_purchase_evidence_v1(
 jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.repeat_input('credit',false),'{eligibility,ownPersonalization}','false'),
 '{facts,0,measureKind}','"supplier_credit"'),'{facts,0,money,amountMinor}','"-20"'),'{facts,0,allocations,0,amountMinor}','"-20"'),
 '{evidence,documentType}','"credit_note"'),'{facts,0,originalEventId}',(select receipt#>'{events,0,eventId}' from repeat_receipts where name='purchase-1')));
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1050,'restricted adjustment removes its whole purchase lineage');
reset role;
update public.purchase_evidence set own_personalization=true where claim_id=(select (receipt->>'claimId')::uuid from repeat_receipts where name='credit');
select test_set_auth_uid((select user_id from repeat_orgs where name='a'));
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1052,'eligible credit remains in lineage rather than losing the adjustment');
reset role;
update public.purchase_evidence set own_personalization=false where claim_id=(select (receipt->>'claimId')::uuid from repeat_receipts where name='purchase-2');
select test_set_auth_uid((select user_id from repeat_orgs where name='a'));
select is(jsonb_array_length(pg_temp.repeat_read()->'facts'),1051,'withdrawal takes effect immediately with no stale profile cache');
select is((select sum(quantity_on_hand) from public.inventory_items),20::bigint,'history and preferences never receive or consume stock');
select * from finish();
rollback;

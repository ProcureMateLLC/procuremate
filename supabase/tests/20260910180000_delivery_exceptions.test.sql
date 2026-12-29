\i supabase/tests/setup.sql
begin;
select plan(43);
do $$
declare v_org uuid; v_user uuid; v_borg uuid; v_buser uuid; v_can uuid; v_item uuid; v_rec uuid; v_vendor uuid; v_invoice uuid;
begin
  select org_id,user_id into v_org,v_user from test_make_org('DeliveryExceptionA');
  select org_id,user_id into v_borg,v_buser from test_make_org('DeliveryExceptionB');
  perform set_config('test.delivery_user',v_user::text,true);
  perform set_config('test.delivery_other_user',v_buser::text,true);
  insert into invoices(organization_id,vendor_name,invoice_date,review_status)
    values(v_borg,'Other tenant invoice',current_date,'approved') returning id into v_invoice;
  perform set_config('test.delivery_other_invoice',v_invoice::text,true);
  insert into canonical_items(canonical_name,vertical,category) values ('Exception test gloves','other','ppe') returning id into v_can;
  insert into inventory_items(organization_id,canonical_item_id,display_name,quantity_on_hand,room_id)
    values(v_org,v_can,'Exception test gloves',5,ensure_unassigned_room(v_org)) returning id into v_item;
  perform set_config('test.delivery_item',v_item::text,true);
  insert into vendors(organization_id,name) values(v_org,'Exception test supplier') returning id into v_vendor;
  insert into recommendations(organization_id,inventory_item_id,suggested_vendor_id,suggested_unit_price,suggested_landed_cost,kind,why,status,expected_qty)
    values(v_org,v_item,v_vendor,1,1,'exact_match','Delivery exception test','awaiting_receipt',10) returning id into v_rec;
  perform set_config('test.delivery_rec',v_rec::text,true);
end $$;
select test_set_auth_uid(current_setting('test.delivery_other_user')::uuid);
select throws_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'partial',7,0,'Short three','cross-org')$$,'P0001','conflict: delivery is no longer awaiting receipt','Other tenant cannot receive the order');
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select throws_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'wrong_item',1,10,'Wrong goods','invalid')$$,'P0001','invalid: quantities do not match this delivery problem','Wrong item cannot add usable stock');
select is((select count(*)::int from mobile_write_commits where request_id='invalid'),0,'Failed validation rolls back claim');
select lives_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'partial',7,0,'Short three','partial')$$,'Partial delivery commits');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),12,'Stocks exactly seven usable units');
select is((select usable_quantity from delivery_exceptions),7,'Retains usable quantity');
select is((select expected_quantity from delivery_exceptions),10,'Retains ordered quantity');
select is((select received_qty from recommendations where id=current_setting('test.delivery_rec')::uuid),7,'Existing recommendation is reconciled to actual quantity');
select lives_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'partial',7,0,'Short three','partial')$$,'Lost response replay succeeds');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),12,'Replay never stocks twice');
select throws_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'partial',6,0,'Short three','partial')$$,'P0001','conflict: request belongs to a different delivery','Changed payload cannot reuse receipt');
select throws_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'partial',7,0,'Short three','other-key')$$,'P0001','conflict: delivery is no longer awaiting receipt','Different key cannot receive terminal order again');
select throws_ok($$insert into delivery_exceptions(organization_id,recommendation_id,claim_id,kind,expected_quantity,usable_quantity,rejected_quantity,created_by) select organization_id,recommendation_id,claim_id,kind,expected_quantity,usable_quantity,rejected_quantity,created_by from delivery_exceptions$$,'42501',null,'Direct exception inserts are forbidden');
select set_config('test.delivery_exception',(select id::text from delivery_exceptions),true);
select test_set_auth_uid(current_setting('test.delivery_other_user')::uuid);
select is((select count(*)::int from delivery_exceptions),0,'RLS hides other tenant exception');
select throws_ok($$select resolve_delivery_exception(current_setting('test.delivery_exception')::uuid,'Refunded')$$,'P0001','not found: delivery problem','Other tenant cannot resolve exception');
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select lives_ok($$select resolve_delivery_exception(current_setting('test.delivery_exception')::uuid,'Supplier refunded missing units')$$,'Resolution persists follow-up');
select lives_ok($$select resolve_delivery_exception(current_setting('test.delivery_exception')::uuid,'Supplier refunded missing units')$$,'Resolution is safe to retry');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),12,'Resolution never changes stock');
set local role postgres;
update recommendations set status='awaiting_receipt' where id=current_setting('test.delivery_rec')::uuid;
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select lives_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'wrong_item',0,10,'Wrong product','wrong')$$,'Wrong goods can be recorded without stock');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),12,'Wrong goods do not change any stock');
set local role postgres;
update recommendations set status='awaiting_receipt' where id=current_setting('test.delivery_rec')::uuid;
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select lives_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'damaged',6,4,'Four damaged','damaged')$$,'Damaged delivery stocks usable portion');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),18,'Damaged units are excluded from stock');
set local role postgres;
update recommendations set status='awaiting_receipt' where id=current_setting('test.delivery_rec')::uuid;
create function pg_temp.fail_exception_completion() returns trigger language plpgsql as $$ begin raise exception 'test: completion failed'; end $$;
create trigger fail_exception_completion before update on mobile_write_commits for each row execute function pg_temp.fail_exception_completion();
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select throws_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'damaged',2,8,'Rollback','rollback')$$,'P0001','test: completion failed','Late receipt failure aborts whole transaction');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),18,'Stock rolls back after late failure');
select is((select count(*)::int from delivery_exceptions where notes='Rollback'),0,'Exception rolls back after late failure');
set local role postgres;
drop trigger fail_exception_completion on mobile_write_commits;
select test_set_auth_uid(current_setting('test.delivery_other_user')::uuid);
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'short')$$,'P0001','conflict: selected delivery is no longer awaiting receipt','Matched receive refuses another tenant before stock');
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,11,'short')$$,'P0001','conflict: expected delivery quantity changed; refresh and try again','Matched receive refuses stale expected quantity');
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'pending')$$,'P0001','invalid: delivery reconciliation does not match quantity','Direct caller cannot leave reconciliation pending');
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',current_setting('test.delivery_other_invoice')::uuid,10,'short')$$,'P0001','forbidden: invoice not found in org','Matched receive cannot attach another tenant invoice');
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,jsonb_build_object('kind','invoice','ref_id',current_setting('test.delivery_other_invoice')),null,10,'short')$$,'P0001','forbidden: proof (invoice not approved or wrong org)','Existing proof guard rejects another tenant invoice proof');
select lives_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'short')$$,'Matched receive commits stock and recommendation together');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),22,'Normal receive adds exactly four units');
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'short')$$,'P0001','conflict: selected delivery is no longer awaiting receipt','Terminal recommendation cannot be stocked twice');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),22,'Terminal replay leaves stock unchanged');
set local role postgres;
update recommendations set status='awaiting_receipt' where id=current_setting('test.delivery_rec')::uuid;
create trigger fail_matched_completion before update on recommendations for each row execute function pg_temp.fail_exception_completion();
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'short')$$,'P0001','test: completion failed','Failed recommendation transition aborts matched stocking');
select is((select sum(quantity_on_hand)::int from inventory_items where display_name='Exception test gloves'),22,'Matched stock rolls back after late transition failure');
set local role postgres;
drop trigger fail_matched_completion on recommendations;
update users set role='staff'  where id=current_setting('test.delivery_user')::uuid;
select test_set_auth_uid(current_setting('test.delivery_user')::uuid);
select throws_ok($$select receive_delivery_exception(current_setting('test.delivery_rec')::uuid,'damaged',0,10,'Broken','staff')$$,'P0001','forbidden: cannot receive deliveries','Staff cannot receive exceptions');
select throws_ok($$select resolve_delivery_exception(current_setting('test.delivery_exception')::uuid,'Refunded')$$,'P0001','forbidden: cannot resolve delivery problems','Staff cannot resolve exceptions');
select throws_ok($$select receive_matched_delivery(current_setting('test.delivery_rec')::uuid,4,current_setting('test.delivery_item')::uuid,null,null,null,true,'{"kind":"user_confirmed","ref_id":null}',null,10,'short')$$,'P0001','forbidden: cannot receive deliveries','Staff cannot invoke matched receiving');

-- The existing service-role purge relies on tenant FK cascades. Exceptions must
-- leave with their tenant, without blocking recommendation/receipt cascades.
set local role postgres;
select set_config('test.delivery_org', (select organization_id::text from users
  where id=current_setting('test.delivery_user')::uuid), true);
select set_config('test.delivery_other_org', (select organization_id::text from users
  where id=current_setting('test.delivery_other_user')::uuid), true);
update organizations set deleted_at=now()-interval '91 days'
  where id=current_setting('test.delivery_org')::uuid;
select set_config('request.jwt.claim.role','service_role',true);
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select lives_ok($$select purge_deleted_organizations()$$,'Expired organization with delivery exceptions can be purged');
select is((select count(*)::int from organizations where id=current_setting('test.delivery_org')::uuid),0,'Purge removes the expired tenant');
select is((select count(*)::int from delivery_exceptions where organization_id=current_setting('test.delivery_org')::uuid),0,'Purge removes that tenant delivery exceptions');
select is((select count(*)::int from organizations where id=current_setting('test.delivery_other_org')::uuid),1,'Purge preserves the active other tenant');
select * from finish();
rollback;

\i supabase/tests/setup.sql
begin;
select plan(10);

-- ---------------------------------------------------------------------------
-- Location System v2 — the building tier + Transfer event (migrations 0077/0078).
-- A move is ONE transfers row with the two balance rows linked via transfer_id.
-- ---------------------------------------------------------------------------

select has_table('transfers');
select has_function(
  'public', 'apply_transfer',
  ARRAY['uuid', 'uuid', 'integer', 'transfer_source_t', 'numeric', 'text'],
  'apply_transfer present'
);
select has_column('inventory_changes', 'transfer_id');
select has_column('rooms', 'location_id');
select has_function('public', 'create_building', ARRAY['text', 'text'], 'create_building present');

-- A facility with two rooms; the owner creates the building + rooms via the RPCs.
do $$
declare v_org uuid; v_user uuid; v_b uuid; v_r1 uuid; v_r2 uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('XferOrg');
  perform set_config('test.org', v_org::text, true);
  perform set_config('test.user', v_user::text, true);
  perform test_set_auth_uid(v_user);
  v_b  := create_building('Main building');
  v_r1 := create_room('Central supply', v_b);
  v_r2 := create_room('Med room', v_b);
  perform set_config('test.r1', v_r1::text, true);
  perform set_config('test.r2', v_r2::text, true);
end $$;

-- Seed a canonical product + a stocked source item in room 1 (postgres bypass).
set local role postgres;
do $$
declare v_can uuid; v_item uuid;
begin
  insert into canonical_items (canonical_name, vertical, category)
    values ('Nitrile gloves', 'other', 'ppe') returning id into v_can;
  insert into inventory_items
    (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
    values (current_setting('test.org')::uuid, v_can, 'Nitrile gloves',
            current_setting('test.r1')::uuid, 20, '{}'::jsonb)
    returning id into v_item;
  perform set_config('test.can', v_can::text, true);
  perform set_config('test.item', v_item::text, true);
end $$;

-- Move 6 boxes Central supply -> Med room as the authenticated owner.
do $$
begin
  perform test_set_auth_uid(current_setting('test.user')::uuid);
  perform apply_transfer(
    current_setting('test.item')::uuid, current_setting('test.r2')::uuid, 6
  );
end $$;
set local role postgres;

select is(
  (select quantity_on_hand from inventory_items where id = current_setting('test.item')::uuid),
  14,
  'source room on-hand drops by the moved quantity'
);

select is(
  (select count(*)::int from inventory_items
     where organization_id = current_setting('test.org')::uuid
       and room_id = current_setting('test.r2')::uuid
       and canonical_item_id = current_setting('test.can')::uuid
       and removed_at is null),
  1,
  'destination room gains exactly one record for the product'
);

select is(
  (select quantity_on_hand from inventory_items
     where organization_id = current_setting('test.org')::uuid
       and room_id = current_setting('test.r2')::uuid
       and canonical_item_id = current_setting('test.can')::uuid),
  6,
  'destination record holds the moved quantity'
);

select is(
  (select count(*)::int from transfers
     where organization_id = current_setting('test.org')::uuid
       and from_room_id = current_setting('test.r1')::uuid
       and to_room_id = current_setting('test.r2')::uuid
       and quantity = 6),
  1,
  'one transfer event records the move with from -> to'
);

select is(
  (select count(*)::int from inventory_changes
     where organization_id = current_setting('test.org')::uuid
       and transfer_id is not null),
  2,
  'both balance rows are linked to the transfer event'
);

select * from finish();
rollback;

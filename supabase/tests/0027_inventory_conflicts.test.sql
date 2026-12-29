\i supabase/tests/setup.sql
begin;
select plan(8);

select has_table('public', 'inventory_conflicts', 'inventory_conflicts exists');
select has_column('public', 'inventory_items', 'urgency_frozen', 'urgency_frozen column added');
select has_column('public', 'inventory_items', 'conflict_open_id', 'conflict_open_id column added');

-- Trigger behavior: insert a conflict freezes urgency
do $$
declare
  v_org uuid; v_user uuid; v_item uuid; v_conf uuid;
begin
  select org_id, user_id into v_org, v_user from test_make_org('ConflictTest');
  insert into inventory_items (organization_id, display_name, quantity_on_hand)
    values (v_org, 'TestItem', 10) returning id into v_item;
  insert into inventory_conflicts (inventory_item_id, organization_id, conflict_type, value_a, value_b)
    values (v_item, v_org, 'vision_vs_chat',
            jsonb_build_object('source','chat','count',10),
            jsonb_build_object('source','vision','count',7))
    returning id into v_conf;
end $$;

select is(
  (select urgency_frozen from inventory_items where display_name='TestItem'),
  true,
  'urgency_frozen set true after conflict insert'
);
select isnt(
  (select conflict_open_id from inventory_items where display_name='TestItem'),
  null,
  'conflict_open_id populated'
);

-- Resolving the only open conflict unfreezes urgency
update inventory_conflicts
   set resolved_at = now(),
       resolution = jsonb_build_object('chosen','b','count',7)
 where id = (select id from inventory_conflicts limit 1);

select is(
  (select urgency_frozen from inventory_items where display_name='TestItem'),
  false,
  'urgency_frozen cleared after resolution'
);
select is(
  (select conflict_open_id from inventory_items where display_name='TestItem'),
  null::uuid,
  'conflict_open_id cleared'
);

-- Two open conflicts: resolving one does NOT unfreeze
do $$
declare
  v_item uuid;
begin
  v_item := (select id from inventory_items where display_name='TestItem');
  insert into inventory_conflicts (inventory_item_id, organization_id, conflict_type, value_a, value_b)
    select v_item, organization_id, 'vision_vs_vision'::conflict_type_t,
           jsonb_build_object('source','vision_a','count',5),
           jsonb_build_object('source','vision_b','count',9)
      from inventory_items where id = v_item;
  insert into inventory_conflicts (inventory_item_id, organization_id, conflict_type, value_a, value_b)
    select v_item, organization_id, 'vision_vs_vision'::conflict_type_t,
           jsonb_build_object('source','vision_a','count',6),
           jsonb_build_object('source','vision_b','count',10)
      from inventory_items where id = v_item;
  update inventory_conflicts set resolved_at = now()
   where id = (
     select id from inventory_conflicts
      where inventory_item_id = v_item and resolved_at is null
      order by opened_at
      limit 1
   );
end $$;
select is(
  (select urgency_frozen from inventory_items where display_name='TestItem'),
  true,
  'urgency stays frozen while another open conflict exists'
);

select * from finish();
rollback;

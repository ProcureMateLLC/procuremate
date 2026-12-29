-- =============================================================================
-- Location System v2 — Stage 1b: the Transfer as one event.
--
--
-- A move used to be two orphan inventory_changes rows (−N, +N, source
-- internal_transfer) with no origin/destination. Now every move is a single
-- `transfers` row — item, qty, from_room, to_room, actor, source, confidence —
-- and the two balance-changing rows are LINKED to it via transfer_id. The money
-- trail (inventory_changes) is unchanged, so quantities still derive from the two
-- rows; the transfer event is what the Changes tab renders as one line and what
-- burn math excludes so a relocation never reads as usage.
-- =============================================================================

create type transfer_source_t as enum ('manual', 'camera', 'rebalance');

create table transfers (
  id uuid primary key default uuid_generate_v4(),
  organization_id uuid not null references organizations(id) on delete cascade,
  -- The product moved (denormalized from the source item; both room records share it).
  canonical_item_id uuid,
  display_name text not null,
  quantity integer not null check (quantity > 0),
  from_room_id uuid references rooms(id) on delete set null,
  to_room_id   uuid references rooms(id) on delete set null,
  from_item_id uuid references inventory_items(id) on delete set null,
  to_item_id   uuid references inventory_items(id) on delete set null,
  source transfer_source_t not null default 'manual',
  -- Detection confidence for camera-sourced moves; null for manual/rebalance.
  confidence numeric,
  notes text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);
create index transfers_org_idx on transfers(organization_id);
create index transfers_from_room_idx on transfers(from_room_id);
create index transfers_to_room_idx on transfers(to_room_id);
create index transfers_created_idx on transfers(created_at desc);

alter table transfers enable row level security;
create policy "transfers_select" on transfers for select to authenticated
  using (organization_id = current_organization_id());
create policy "transfers_insert" on transfers for insert to authenticated
  with check (organization_id = current_organization_id());

-- Link the two balance rows to their transfer event.
alter table inventory_changes
  add column if not exists transfer_id uuid references transfers(id) on delete set null;
create index if not exists inventory_changes_transfer_idx on inventory_changes(transfer_id);

-- ---------------------------------------------------------------------------
-- apply_transfer — the single entry point for a move. Atomically: validate the
-- source, find-or-create the destination room's per-product record, write ONE
-- transfers row, apply the two linked inventory_changes, and stamp them with the
-- transfer_id. A move is constrained to rooms within the SAME building/location
-- (rebalance and the Move panel are both intra-location).
-- ---------------------------------------------------------------------------
create or replace function apply_transfer(
  p_from_item   uuid,
  p_to_room_id  uuid,
  p_quantity    integer,
  p_source      transfer_source_t default 'manual',
  p_confidence  numeric default null,
  p_notes       text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_org         uuid := current_organization_id();
  v_can         uuid;
  v_name        text;
  v_qty         integer;
  v_from_room   uuid;
  v_to_item     uuid;
  v_created     boolean := false;
  v_transfer    uuid;
  v_c1          uuid;
  v_c2          uuid;
begin
  if role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'invalid: quantity must be > 0';
  end if;

  select canonical_item_id, display_name, quantity_on_hand, room_id
    into v_can, v_name, v_qty, v_from_room
    from inventory_items
   where id = p_from_item and organization_id = v_org and removed_at is null;
  if not found then
    raise exception 'forbidden: source item not found in org';
  end if;
  if v_can is null then
    raise exception 'invalid: this item cannot be moved between rooms';
  end if;
  if v_from_room = p_to_room_id then
    raise exception 'invalid: item is already in that room';
  end if;
  if p_quantity > coalesce(v_qty, 0) then
    raise exception 'invalid: only % on hand to move', coalesce(v_qty, 0);
  end if;

  -- Destination must be a real room in this org, in the SAME building as the source.
  if not exists (
    select 1
      from rooms dr
      join rooms sr on sr.id = v_from_room
     where dr.id = p_to_room_id
       and dr.organization_id = v_org
       and dr.location_id = sr.location_id
  ) then
    raise exception 'forbidden: destination room not found in the same location';
  end if;

  -- Find-or-create the destination room's record for this product.
  select id into v_to_item
    from inventory_items
   where organization_id = v_org and canonical_item_id = v_can
     and room_id = p_to_room_id and removed_at is null
   limit 1;
  if v_to_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, room_id, quantity_on_hand, source_breakdown)
      values (v_org, v_can, v_name, p_to_room_id, 0, '{}'::jsonb)
      returning id into v_to_item;
    v_created := true;
  end if;

  insert into transfers
    (organization_id, canonical_item_id, display_name, quantity,
     from_room_id, to_room_id, from_item_id, to_item_id, source, confidence, notes, created_by)
    values (v_org, v_can, v_name, p_quantity,
     v_from_room, p_to_room_id, p_from_item, v_to_item, p_source, p_confidence, p_notes, auth.uid())
    returning id into v_transfer;

  -- The two balance rows. internal_transfer + user_stated proof is an allowed combo.
  v_c1 := apply_inventory_change_v2(p_from_item, -p_quantity, 'internal_transfer',
            jsonb_build_object('kind','user_stated','ref_id', null));
  v_c2 := apply_inventory_change_v2(v_to_item, p_quantity, 'internal_transfer',
            jsonb_build_object('kind','user_stated','ref_id', null));

  update inventory_changes set transfer_id = v_transfer where id in (v_c1, v_c2);

  return jsonb_build_object(
    'transfer_id', v_transfer,
    'to_item_id',  v_to_item,
    'moved',       p_quantity,
    'created_dest', v_created
  );
end $$;

revoke all on function apply_transfer(uuid, uuid, integer, transfer_source_t, numeric, text)
  from public, anon;
grant execute on function apply_transfer(uuid, uuid, integer, transfer_source_t, numeric, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Fix the guest "ask" writer so a room can request what it does NOT already have.
--
-- The bug: room_qr_request_stock (migration 20260719140000) required the product
-- to already be stocked in the REQUESTING room:
--
--     select display_name ... from inventory_items
--      where organization_id = p_org and room_id = p_room_id
--        and canonical_item_id = p_canonical_item_id ...
--     if v_display is null then
--       raise exception 'invalid: that product is not stocked in this room';
--
-- That contradicts the whole point of the flow AND how it is fulfilled. A room
-- scans its code and asks for stock BECAUSE it is short or has none — and
-- receive_request sources the goods from the HUB building's other rooms
-- (r.id <> v_req.room_id), delivering INTO the requesting room. So requiring the
-- product to already be in the requesting room rejected exactly the asks the
-- feature exists to serve, and every rejection surfaced to the guest as an opaque
-- 500 ("Something went wrong on our end"). The loader (loadGuestRequestables)
-- correctly offers the org's whole catalogue; the writer just disagreed.
--
-- Fix: validate the product against the ORG catalogue (any room, not removed) —
-- i.e. "is this a real product this org tracks?" — which matches what the loader
-- offers and what fulfilment can source. Nothing else changes: same signature,
-- same hub routing, same service-role gate, still writes status 'requested'.
--
-- (The companion app-layer fix stops the loader offering products with a NULL
-- canonical_item_id at all: they can never be fulfilled — receive_request matches
-- the hub's stock on canonical_item_id — and their normalized-name key crashed
-- this RPC's uuid parameter before the body even ran.)
-- ---------------------------------------------------------------------------
create or replace function public.room_qr_request_stock(
  p_org               uuid,
  p_room_id           uuid,
  p_canonical_item_id uuid,
  p_display_name      text,
  p_qty               integer,
  p_submitter         text
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id       uuid;
  v_name     text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_display  text;
  v_room_loc uuid;
  v_hub      uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;
  if p_canonical_item_id is null then
    raise exception 'invalid: product required';
  end if;

  select location_id into v_room_loc
    from rooms
   where id = p_room_id and organization_id = p_org and qr_enabled = true;
  if not found then
    raise exception 'forbidden: room not found or QR disabled';
  end if;

  select hub_location_id into v_hub from organizations where id = p_org;  -- may be null
  -- Only meaningful when a hub is configured: a hub room can't ask its own hub.
  if v_hub is not null and v_room_loc is not distinct from v_hub then
    raise exception 'invalid: this room is in the hub building';
  end if;

  -- Validate against the ORG catalogue, not the requesting room: a room asks for
  -- what it does NOT have, and the goods are sourced from the hub. Prefer the
  -- requesting room's own name for the product when it happens to stock it, else
  -- any row in the org, as the display fallback when the caller sends none.
  select display_name into v_display
    from inventory_items
   where organization_id = p_org
     and canonical_item_id = p_canonical_item_id and removed_at is null
   order by (room_id = p_room_id) desc, created_at
   limit 1;
  if v_display is null then
    raise exception 'invalid: that product is not in this organisation''s catalogue';
  end if;

  insert into stock_requests
    (organization_id, room_id, canonical_item_id, display_name, quantity,
     requested_by_name, fulfilling_location_id, status)
    values (p_org, p_room_id, p_canonical_item_id,
            coalesce(nullif(btrim(p_display_name), ''), v_display),
            p_qty, v_name, v_hub, 'requested')
    returning id into v_id;
  return v_id;
end $$;

-- Service-role only, unchanged from the original definition.
revoke all on function public.room_qr_request_stock(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated;

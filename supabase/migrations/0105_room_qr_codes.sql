-- 0105_room_qr_codes.sql
-- Permanent per-room QR codes for no-login guest inventory upload.
-- Adds rooms.qr_token / qr_enabled, admin token RPCs (org-guarded), and a
-- service-role-only writer that merges a guest submission into room stock by
-- reusing the org-explicit base writer apply_inventory_change.

alter table rooms
  add column if not exists qr_token text unique,
  add column if not exists qr_enabled boolean not null default true;

-- url-safe 32-char token (128-bit) from a core uuid; no pgcrypto/extensions
-- dependency, so it works under `search_path = public`.
create or replace function room_qr_new_token()
returns text language sql volatile set search_path = public as $$
  select replace(gen_random_uuid()::text, '-', '');
$$;

create or replace function ensure_room_qr_token(p_room_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_org   uuid := current_organization_id();
  v_token text;
  v_name  text;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  select qr_token, name into v_token, v_name
    from rooms where id = p_room_id and organization_id = v_org;
  if not found then raise exception 'forbidden: room not found in org'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: the Unassigned room cannot have a QR code';
  end if;
  if v_token is null then
    v_token := room_qr_new_token();
    update rooms set qr_token = v_token, qr_enabled = true
      where id = p_room_id and organization_id = v_org;
  end if;
  return v_token;
end $$;

create or replace function regenerate_room_qr_token(p_room_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_org   uuid := current_organization_id();
  v_token text := room_qr_new_token();
  v_name  text;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  select name into v_name from rooms where id = p_room_id and organization_id = v_org;
  if not found then raise exception 'forbidden: room not found in org'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: the Unassigned room cannot have a QR code';
  end if;
  update rooms set qr_token = v_token, qr_enabled = true
    where id = p_room_id and organization_id = v_org;
  return v_token;
end $$;

create or replace function set_room_qr_enabled(p_room_id uuid, p_enabled boolean)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  update rooms set qr_enabled = coalesce(p_enabled, true)
    where id = p_room_id and organization_id = v_org;
  if not found then raise exception 'forbidden: room not found in org'; end if;
end $$;

-- Service-role-only guest writer. org/room are passed explicitly (no session
-- context exists for a guest). Mirrors the 0099 merge-on-add key, then defers to
-- the org-explicit base writer for the quantity change + ledger row.
create or replace function room_qr_add_item(
  p_org               uuid,
  p_room_id           uuid,
  p_canonical_item_id uuid,
  p_display_name      text,
  p_qty               integer,
  p_submitter         text
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_item uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;
  if p_canonical_item_id is null then
    raise exception 'invalid: canonical item required';
  end if;
  if not exists (
    select 1 from rooms
     where id = p_room_id and organization_id = p_org and qr_enabled = true
  ) then
    raise exception 'forbidden: room not found or QR disabled';
  end if;

  select id into v_item
    from inventory_items
   where organization_id = p_org
     and canonical_item_id = p_canonical_item_id
     and room_id = p_room_id
     and removed_at is null
   order by created_at
   limit 1;

  if v_item is null then
    insert into inventory_items
      (organization_id, canonical_item_id, display_name, zone_id, room_id,
       quantity_on_hand, source_breakdown)
      values (p_org, p_canonical_item_id, p_display_name, null, p_room_id, 0, '{}'::jsonb)
      returning id into v_item;
  end if;

  perform apply_inventory_change(
    p_org, v_item, p_qty, 'manual'::inventory_change_source_t, null,
    jsonb_build_object('kind', 'room_qr', 'submitter', p_submitter)::text, null
  );
  return v_item;
end $$;

grant execute on function ensure_room_qr_token(uuid) to authenticated;
grant execute on function regenerate_room_qr_token(uuid) to authenticated;
grant execute on function set_room_qr_enabled(uuid, boolean) to authenticated;
-- room_qr_add_item + room_qr_new_token: no authenticated/anon grant. Service-role
-- bypasses grants; lock everyone else out explicitly.
revoke all on function room_qr_add_item(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated;
revoke all on function room_qr_new_token() from public, anon, authenticated;

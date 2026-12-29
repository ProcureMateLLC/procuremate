-- Verified API security scan: enforce the same boundaries at the Data API.
-- Reversible: restore prior policies/grants/functions; is_curated can be dropped
-- without deleting identifier rows. No tenant data is deleted or reassigned.
-- Live-table safety: metadata-only boolean default (Postgres 17), policy/grant
-- changes, and function replacements. No index build or table rewrite.
-- Stage 2: merge only AFTER the Stage 1 server release is deployed and verified.
-- Direct message writes and client-selected Zinc handles stop working immediately.
-- This commit must ship separately from the additive prerequisites/application PR.
begin;
set local lock_timeout = '5s';

-- F2: only the existing invitation/onboarding SECURITY DEFINER paths may create
-- memberships. Their grants and transaction behavior are unchanged.
drop policy if exists users_insert_by_owner_manager on public.users;
revoke insert on public.users from public, anon, authenticated;

-- F4/F7/F8: retain tenant reads, enforce management authorization on every write.

drop policy if exists locations_insert on public.locations;
create policy locations_insert on public.locations
  for insert to authenticated with check (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()));

drop policy if exists locations_update on public.locations;
create policy locations_update on public.locations
  for update to authenticated using (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()))
  with check (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()));

drop policy if exists locations_delete on public.locations;
create policy locations_delete on public.locations
  for delete to authenticated using (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()));

drop policy if exists zones_insert on public.zones;
create policy zones_insert on public.zones
  for insert to authenticated with check (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()));

drop policy if exists zones_update on public.zones;
create policy zones_update on public.zones
  for update to authenticated using (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()))
  with check (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()));

drop policy if exists zones_delete on public.zones;
create policy zones_delete on public.zones
  for delete to authenticated using (organization_id = (select public.current_organization_id()) and (select public.is_owner_or_manager()));

drop policy if exists vendors_insert on public.vendors;
create policy vendors_insert on public.vendors
  for insert to authenticated with check (organization_id = (select public.current_organization_id()) and (select public.role_has_capability(auth.uid(), 'vendor.manage')));

drop policy if exists vendors_update on public.vendors;
create policy vendors_update on public.vendors
  for update to authenticated using (organization_id = (select public.current_organization_id()) and (select public.role_has_capability(auth.uid(), 'vendor.manage')))
  with check (organization_id = (select public.current_organization_id()) and (select public.role_has_capability(auth.uid(), 'vendor.manage')));

drop policy if exists vendors_delete on public.vendors;
create policy vendors_delete on public.vendors
  for delete to authenticated using (organization_id = (select public.current_organization_id()) and (select public.role_has_capability(auth.uid(), 'vendor.manage')));

-- F6/F21: preserve existing location semantics, add the missing role gate.

create or replace function create_building(p_name text, p_address text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
  v_id   uuid;
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: location name required'; end if;
  if exists (select 1 from locations where organization_id = v_org and lower(name) = lower(v_name)) then
    raise exception 'invalid: a location with that name already exists';
  end if;
  insert into locations (organization_id, name, address,
    sort_order)
    values (v_org, v_name, nullif(trim(coalesce(p_address,'')), ''),
      coalesce((select max(sort_order) + 1 from locations where organization_id = v_org), 0))
    returning id into v_id;
  return v_id;
end $$;

create or replace function create_room(p_name text, p_location_id uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org      uuid := current_organization_id();
  v_name     text := trim(coalesce(p_name, ''));
  v_building uuid;
  v_id       uuid;
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: room name required'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'invalid: "Unassigned" is a reserved room name';
  end if;

  if p_location_id is not null then
    if not exists (select 1 from locations where id = p_location_id and organization_id = v_org) then
      raise exception 'forbidden: location not found in org';
    end if;
    v_building := p_location_id;
  else
    select id into v_building from locations where organization_id = v_org
      order by sort_order, created_at limit 1;
    if v_building is null then
      insert into locations (organization_id, name)
        values (v_org, 'Main building') returning id into v_building;
    end if;
  end if;

  if exists (
    select 1 from rooms where location_id = v_building and lower(name) = lower(v_name)
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  insert into rooms (organization_id, location_id, name)
    values (v_org, v_building, v_name) returning id into v_id;
  return v_id;
end $$;

create or replace function rename_building(p_id uuid, p_name text, p_address text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: location name required'; end if;
  if exists (
    select 1 from locations where organization_id = v_org and lower(name) = lower(v_name) and id <> p_id
  ) then
    raise exception 'invalid: a location with that name already exists';
  end if;
  update locations
     set name = v_name,
         address = coalesce(nullif(trim(coalesce(p_address,'')), ''), address)
   where id = p_id and organization_id = v_org;
  if not found then raise exception 'forbidden: location not found in org'; end if;
end $$;

create or replace function delete_building(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if not exists (select 1 from locations where id = p_id and organization_id = v_org) then
    raise exception 'forbidden: location not found in org';
  end if;
  if exists (select 1 from rooms where location_id = p_id and organization_id = v_org) then
    raise exception 'invalid: this location still has rooms — move or delete them first';
  end if;
  delete from locations where id = p_id and organization_id = v_org;
end $$;

create or replace function rename_room(p_id uuid, p_name text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_name text := trim(coalesce(p_name, ''));
  v_loc  uuid;
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if v_name = '' then raise exception 'invalid: room name required'; end if;
  if lower(v_name) in ('unassigned', 'receiving') then
    raise exception 'invalid: "%" is a reserved room name', initcap(v_name);
  end if;
  select location_id into v_loc from rooms where id = p_id and organization_id = v_org;
  if v_loc is null then raise exception 'forbidden: room not found in org'; end if;
  if exists (
    select 1 from rooms
     where id = p_id and organization_id = v_org and lower(name) in ('unassigned', 'receiving')
  ) then
    raise exception 'forbidden: a reserved room cannot be renamed';
  end if;
  if exists (
    select 1 from rooms
     where location_id = v_loc and lower(name) = lower(v_name) and id <> p_id
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  update rooms set name = v_name where id = p_id and organization_id = v_org;
end $$;

create or replace function reorder_buildings(p_ids uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); i int;
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if exists (
    select 1 from unnest(p_ids) as x(id)
     where not exists (
       select 1 from locations l where l.id = x.id and l.organization_id = v_org
     )
  ) then
    raise exception 'forbidden: a location was not found in org';
  end if;
  for i in 1 .. coalesce(array_length(p_ids, 1), 0) loop
    update locations set sort_order = i
     where id = p_ids[i] and organization_id = v_org;
  end loop;
end $$;

create or replace function reorder_rooms(p_ids uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); i int;
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  if exists (
    select 1 from unnest(p_ids) as x(id)
     where not exists (
       select 1 from rooms r where r.id = x.id and r.organization_id = v_org
     )
  ) then
    raise exception 'forbidden: a room was not found in org';
  end if;
  for i in 1 .. coalesce(array_length(p_ids, 1), 0) loop
    update rooms set sort_order = i
     where id = p_ids[i] and organization_id = v_org;
  end loop;
end $$;

create or replace function move_room_to_building(p_room uuid, p_building uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id(); v_name text;
begin
  if public.is_owner_or_manager() is not true then
    raise exception 'forbidden: owner or manager required' using errcode = '42501';
  end if;
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  select name into v_name from rooms where id = p_room and organization_id = v_org;
  if v_name is null then raise exception 'forbidden: room not found in org'; end if;
  if lower(v_name) = 'unassigned' then
    raise exception 'forbidden: the Unassigned room cannot be moved';
  end if;
  if not exists (select 1 from locations where id = p_building and organization_id = v_org) then
    raise exception 'forbidden: location not found in org';
  end if;
  if exists (
    select 1 from rooms
     where location_id = p_building and lower(name) = lower(v_name) and id <> p_room
  ) then
    raise exception 'invalid: a room with that name already exists in this location';
  end if;
  update rooms set location_id = p_building where id = p_room and organization_id = v_org;
end $$;

-- F24: these legacy QR mutators have no application callers. The supported
-- management route writes rooms under its owner/manager policy.
revoke execute on function public.set_room_qr_enabled(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.regenerate_room_qr_token(uuid) from public, anon, authenticated;
revoke execute on function public.ensure_room_qr_token(uuid) from public, anon, authenticated;

-- F23: the retired webcam cannot insert or rewrite preview URLs. Preserve the
-- supported review dismissal fields used by lib/review/decide.ts.
revoke insert, update on public.camera_events from public, anon, authenticated;
grant update (status, reviewed_by, reviewed_at) on public.camera_events to authenticated;

-- F5: new basenames contain the uploader id (the installed phone expects exactly
-- three path segments); old keys are readable only when Storage
-- itself recorded their uploader. Unknown legacy ownership fails closed; message
-- payloads are user-editable and cannot establish ownership of an attachment.
drop policy if exists chat_attachments_rw on storage.objects;
create policy chat_attachments_rw on storage.objects
  for all to authenticated
  using (
    bucket_id = 'chat-attachments'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = (select public.current_organization_id())::text
    and (
      (array_length(storage.foldername(name), 1) = 2
        and left(split_part(name, '/', 3), 37) = (select auth.uid())::text || '_')
      or (array_length(storage.foldername(name), 1) = 2 and owner_id = (select auth.uid())::text)
    )
  )
  with check (
    bucket_id = 'chat-attachments'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = (select public.current_organization_id())::text
    and array_length(storage.foldername(name), 1) = 2
    and (left(split_part(name, '/', 3), 37) = (select auth.uid())::text || '_'
      or owner_id = (select auth.uid())::text)
  );

-- F25: assistant proposals and claim/receipt rows are server-authored. Reads
-- remain private to the thread author, and deleting a thread still cascades.
revoke insert, update, delete on public.chat_messages from public, anon, authenticated;
drop policy if exists chat_messages_insert on public.chat_messages;
drop policy if exists chat_messages_update on public.chat_messages;
drop policy if exists chat_messages_delete on public.chat_messages;

-- F10/F11: only the trusted server may store a handle Zinc just created. Public
-- clients can still read safe connection status fields, never the account handle.
revoke execute on function public.retailer_connection_upsert(text, text, text) from public, anon, authenticated;
revoke select on public.retailer_connections from public, anon, authenticated;
grant select (id, organization_id, provider, retailer, status, last_verified_at,
  connected_by, created_at, updated_at) on public.retailer_connections to authenticated;

-- F15: source is caller-controlled, so legacy global rows cannot be certified
-- by their source string. Keep every row, but hide uncertified global mappings
-- until an operator verifies provenance and deliberately sets is_curated=true.
drop policy if exists item_identifiers_select on public.item_identifiers;
create policy item_identifiers_select on public.item_identifiers for select to authenticated
  using (organization_id = (select public.current_organization_id())
    or (organization_id is null and is_curated));
revoke insert, update, delete on public.item_identifiers from public, anon, authenticated;

create or replace function public.upsert_item_identifier(
  p_canonical_item uuid,
  p_identifier_type identifier_type_t,
  p_raw_value text,
  p_vendor_id uuid default null,
  p_source text default 'manual'
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.current_organization_id();
  v_id uuid;
  v_t identifier_type_t := p_identifier_type;
  v_v text := p_raw_value;
begin
  if v_org is null or public.role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if not exists (select 1 from public.inventory_items where organization_id = v_org
    and canonical_item_id = p_canonical_item and removed_at is null) then
    raise exception 'forbidden: product not in organization' using errcode = '42501';
  end if;
  if p_vendor_id is not null and not exists (select 1 from public.vendors
    where id = p_vendor_id and organization_id = v_org) then
    raise exception 'forbidden: vendor not in organization' using errcode = '42501';
  end if;
  if p_identifier_type in ('upc', 'ean', 'gtin', 'ndc') then
    select type, value into v_t, v_v from public.resolve_identifier(p_raw_value, p_identifier_type);
  end if;
  insert into public.item_identifiers
    (canonical_item_id, identifier_type, identifier_value, vendor_id, organization_id, source)
  values (p_canonical_item, v_t, v_v, p_vendor_id, v_org, p_source)
  on conflict (identifier_type, identifier_value,
    coalesce(organization_id, nil_uuid()), coalesce(vendor_id, nil_uuid()))
  do update set source = excluded.source, verified_at = now()
    where item_identifiers.canonical_item_id = excluded.canonical_item_id
  returning id into v_id;
  if v_id is null then
    raise exception 'identifier already belongs to another product' using errcode = '23505';
  end if;
  return v_id;
end $$;

commit;

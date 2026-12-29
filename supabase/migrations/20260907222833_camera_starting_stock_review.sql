-- Reviewed starting stock, through the existing scan ledger and undo.
-- Local implementation only: deploy before exposing the review UI. This is a
-- human-confirmed baseline, not permission for an uncalibrated model to count.
begin;

create table public.camera_stock_state (
  room_id uuid primary key references public.rooms(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  inventory_revision bigint not null default 0,
  capture_epoch uuid
);
alter table public.camera_stock_state enable row level security;
create policy camera_stock_state_read on public.camera_stock_state for select
  using (organization_id = public.current_organization_id());
revoke all on public.camera_stock_state from anon, authenticated;
grant select on public.camera_stock_state to authenticated;
grant all on public.camera_stock_state to service_role;

create table public.camera_stock_reviews (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  room_id uuid not null references public.rooms(id) on delete cascade,
  camera_id uuid not null references public.cameras(id) on delete cascade,
  agent_ref uuid not null references public.agents(id) on delete cascade,
  inventory_revision bigint not null,
  monitoring_revision text not null,
  created_by uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null default (now() + interval '5 minutes'),
  receipt jsonb,
  created_at timestamptz not null default now()
);
alter table public.camera_stock_reviews enable row level security;
create index camera_stock_reviews_org_room_idx on public.camera_stock_reviews(organization_id,room_id);
revoke all on public.camera_stock_reviews from anon, authenticated;
grant all on public.camera_stock_reviews to service_role;

-- Detect ABA changes (take then return), inserts, removals, moves, and identity
-- edits. Private state cannot be forged with an ordinary room PATCH.
create function public.track_camera_stock_revision() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op <> 'INSERT' and old.room_id is not null then
    insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
      select old.room_id,old.organization_id,1 where exists(select 1 from public.rooms where id=old.room_id)
      on conflict(room_id) do update set inventory_revision=camera_stock_state.inventory_revision+1;
  end if;
  if tg_op <> 'DELETE' and new.room_id is not null
     and (tg_op='INSERT' or new.room_id is distinct from old.room_id) then
    insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
      values(new.room_id,new.organization_id,1)
      on conflict(room_id) do update set inventory_revision=camera_stock_state.inventory_revision+1;
  end if;
  return null;
end $$;
revoke all on function public.track_camera_stock_revision() from public,anon,authenticated;
create trigger inventory_camera_stock_revision after insert or update or delete on public.inventory_items
  for each row execute function public.track_camera_stock_revision();

-- Invalidate a pending count even if a room, owner, pause state or area changes
-- away and back before confirmation. Content equality alone cannot detect that.
create function public.track_camera_stock_context() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_cameras uuid[]; v_rooms uuid[];
begin
  if tg_table_name='rooms' then
    v_rooms := array[new.id];
  elsif tg_table_name='cameras' then
    v_cameras := array[new.id];
  else
    v_cameras := array[]::uuid[];
    if tg_op<>'INSERT' and old.label='Inventory area' then v_cameras:=array_append(v_cameras,old.camera_id); end if;
    if tg_op<>'DELETE' and new.label='Inventory area' then v_cameras:=array_append(v_cameras,new.camera_id); end if;
  end if;
  insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
    select id,organization_id,1 from public.rooms where id=any(v_rooms) or camera_id=any(v_cameras)
    on conflict(room_id) do update set inventory_revision=camera_stock_state.inventory_revision+1;
  return null;
end $$;
revoke all on function public.track_camera_stock_context() from public,anon,authenticated;
create trigger camera_stock_owner_revision after update of agent_ref,status on public.cameras
  for each row when (old.agent_ref is distinct from new.agent_ref or old.status is distinct from new.status)
  execute function public.track_camera_stock_context();
create trigger camera_stock_room_revision after update of camera_id on public.rooms
  for each row when (old.camera_id is distinct from new.camera_id)
  execute function public.track_camera_stock_context();
create trigger camera_stock_area_revision after insert or update or delete on public.zones
  for each row execute function public.track_camera_stock_context();

-- Reuse the opaque target revision the helper already persists with each FIFO
-- entry. Rotating the epoch discards pre-baseline facts without a second queue
-- or trusting camera clocks. The existing transaction-time gate calls this too.
create or replace function public.camera_monitoring_config_revision(p_room uuid,p_box jsonb)
returns text language sql stable strict security definer set search_path = '' as $$
  select case when jsonb_typeof(p_box)='object'
    and jsonb_typeof(p_box->'x')='number' and jsonb_typeof(p_box->'y')='number'
    and jsonb_typeof(p_box->'width')='number' and jsonb_typeof(p_box->'height')='number'
  then 'monitoring-v1:' || p_room::text
    || ':' || round((p_box->>'x')::numeric*1000000000)::bigint::text
    || ':' || round((p_box->>'y')::numeric*1000000000)::bigint::text
    || ':' || round((p_box->>'width')::numeric*1000000000)::bigint::text
    || ':' || round((p_box->>'height')::numeric*1000000000)::bigint::text
    || coalesce((select ':stock:' || capture_epoch::text from public.camera_stock_state where room_id=p_room),'')
  else null end
$$;
revoke all on function public.camera_monitoring_config_revision(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.camera_monitoring_config_revision(uuid,jsonb) to service_role;

create function public.begin_camera_stock_review(p_camera uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera public.cameras%rowtype;
  v_room uuid;
  v_box jsonb;
  v_review public.camera_stock_reviews%rowtype;
  v_revision bigint;
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
     or public.role_has_capability(auth.uid(),'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  lock table public.inventory_items in share row exclusive mode;
  select * into v_camera from public.cameras where id=p_camera and organization_id=v_org
    and status='paused' and agent_ref is not null for update;
  if not found then raise exception 'not found: paused camera'; end if;
  select id into v_room from public.rooms where camera_id=p_camera and organization_id=v_org
    and lower(name) not in ('unassigned','receiving') for update;
  if not found then raise exception 'not found: camera room'; end if;
  if exists(select 1 from public.inference_results where camera_id=p_camera and status in ('pending','needs_review')) then
    raise exception 'conflict: review pending movements first';
  end if;
  perform 1 from public.zones where camera_id=p_camera and organization_id=v_org order by id for update;
  select bounding_box into v_box from public.zones where camera_id=p_camera and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  if public.camera_monitoring_config_revision(v_room,v_box) is null then
    raise exception 'conflict: choose the watched area first';
  end if;
  insert into public.camera_stock_state(room_id,organization_id) values(v_room,v_org) on conflict do nothing;
  select inventory_revision into v_revision from public.camera_stock_state where room_id=v_room;
  insert into public.camera_stock_reviews(organization_id,room_id,camera_id,agent_ref,inventory_revision,monitoring_revision,created_by)
    values(v_org,v_room,p_camera,v_camera.agent_ref,v_revision,public.camera_monitoring_config_revision(v_room,v_box),auth.uid())
    returning * into v_review;
  return jsonb_build_object('ticket_id',v_review.id,'room_id',v_room,'expires_at',v_review.expires_at,
    'items',coalesce((select jsonb_agg(jsonb_build_object('inventory_item_id',id,'display_name',display_name,
      'quantity_on_hand',quantity_on_hand,'unit',unit) order by id) from public.inventory_items
      where room_id=v_room and organization_id=v_org and removed_at is null),'[]'::jsonb));
end $$;
revoke all on function public.begin_camera_stock_review(uuid) from public,anon;
grant execute on function public.begin_camera_stock_review(uuid) to authenticated;

create function public.commit_camera_stock_review(p_ticket uuid,p_lines jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_review public.camera_stock_reviews%rowtype;
  v_box jsonb;
  v_revision bigint;
  v_receipt jsonb;
  v_line jsonb;
  v_count integer;
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
     or public.role_has_capability(auth.uid(),'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  -- Claim the ticket before any write. Concurrent retries wait for this exact
  -- receipt, including when two callers submit different counts for one ticket.
  select * into v_review from public.camera_stock_reviews where id=p_ticket and organization_id=v_org for update;
  if not found then raise exception 'not found: stock review'; end if;
  if v_review.receipt is not null then return v_review.receipt || '{"replayed":true}'::jsonb; end if;
  if v_review.expires_at <= clock_timestamp() then raise exception 'conflict: stock review expired'; end if;
  lock table public.inventory_items in share row exclusive mode;
  perform 1 from public.cameras where id=v_review.camera_id and organization_id=v_org
    and agent_ref=v_review.agent_ref and status='paused' for update;
  if not found then raise exception 'conflict: camera changed; count again'; end if;
  perform 1 from public.rooms where id=v_review.room_id and organization_id=v_org
    and camera_id=v_review.camera_id for update;
  if not found then raise exception 'conflict: camera changed; count again'; end if;
  perform 1 from public.zones where camera_id=v_review.camera_id and organization_id=v_org order by id for update;
  select bounding_box into v_box from public.zones where camera_id=v_review.camera_id and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  if public.camera_monitoring_config_revision(v_review.room_id,v_box) is distinct from v_review.monitoring_revision then
    raise exception 'conflict: watched area changed; count again';
  end if;
  select inventory_revision into v_revision from public.camera_stock_state where room_id=v_review.room_id for update;
  if v_revision is distinct from v_review.inventory_revision then raise exception 'conflict: stock changed; count again'; end if;
  if exists(select 1 from public.inference_results where camera_id=v_review.camera_id and status in ('pending','needs_review')) then
    raise exception 'conflict: review pending movements first';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines)>100 then
    raise exception 'invalid: confirm every current item once';
  end if;
  select count(*) into v_count from public.inventory_items where room_id=v_review.room_id and organization_id=v_org and removed_at is null;
  if v_count=0 or jsonb_array_length(p_lines)<>v_count
    or (select count(distinct line->>'inventory_item_id') from jsonb_array_elements(p_lines) line)<>v_count then
    raise exception 'invalid: confirm every current item once';
  end if;
  for v_line in select * from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(v_line)<>'object' or not (v_line ?& array['inventory_item_id','counted_quantity'])
       or (v_line - 'inventory_item_id' - 'counted_quantity')<>'{}'::jsonb then
      raise exception 'invalid: count line';
    end if;
  end loop;
  if v_review.expires_at <= clock_timestamp() then raise exception 'conflict: stock review expired'; end if;
  -- All identity, integer, tenancy and ledger writes stay in the existing seam.
  v_receipt := public.commit_scan_count(v_review.room_id,'camera-stock:'||p_ticket::text,p_lines);
  update public.camera_stock_state set capture_epoch=gen_random_uuid() where room_id=v_review.room_id;
  v_receipt := v_receipt || jsonb_build_object('ticket_id',p_ticket,'replayed',false);
  update public.camera_stock_reviews set receipt=v_receipt where id=p_ticket;
  return v_receipt;
end $$;
revoke all on function public.commit_camera_stock_review(uuid,jsonb) from public,anon;
grant execute on function public.commit_camera_stock_review(uuid,jsonb) to authenticated;

-- A review may have loaded before a baseline commit. Auto-apply already checks
-- target revisions; the final status transition additionally covers every human
-- review RPC. Throwing here rolls back its count and ledger changes together.
create function public.guard_camera_stock_review_epoch() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_epoch uuid; v_room uuid;
begin
  if new.status='approved' and (tg_op='INSERT' or old.status is distinct from 'approved') then
    select r.id,s.capture_epoch into v_room,v_epoch from public.rooms r
      join public.camera_stock_state s on s.room_id=r.id
      where r.id=coalesce(new.source_room_id, (select id from public.rooms where camera_id=new.camera_id))
        and r.organization_id=new.organization_id;
    if v_epoch is not null and (new.source_room_id is distinct from v_room
      or right(coalesce(new.monitoring_config_revision,''),43) is distinct from ':stock:'||v_epoch::text) then
      raise exception 'conflict: movement predates starting stock';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.guard_camera_stock_review_epoch() from public,anon,authenticated;
create trigger inference_result_stock_epoch before insert or update of status on public.inference_results
  for each row execute function public.guard_camera_stock_review_epoch();
commit;

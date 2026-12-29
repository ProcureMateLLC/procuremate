-- Approved on 2026-10-19: starting-stock v2 (preflight, atomic start, pause confirmation, 30-minute window, keep-recorded lines).
-- Reversal: in a forward migration restore commit_camera_stock_review(uuid,jsonb)
-- from 20260908180519, then drop its three-argument overload,
-- start_camera_stock_count(uuid,boolean), camera_stock_count_preflight(uuid),
-- camera_attribution.lock_stock_count_readings(uuid,uuid),
-- camera_attribution.close_stock_count_readings(uuid,uuid), and the
-- camera_pause_confirmation_reset trigger and reset_camera_pause_confirmation().
-- Reset camera_stock_reviews.expires_at's default to five minutes. Leave the new
-- columns unused until a later removal PR after all readers stop using them.
--
-- Lock order: gates and approvals lock reading rows BEFORE inventory_items.
-- Start and commit do the same. After acquiring the inventory table lock they
-- touch readings ONLY through FOR UPDATE SKIP LOCKED, never waiting on a gate.

begin;
set local lock_timeout = '10s';

alter table public.cameras add column paused_at timestamptz, add column pause_confirmed_at timestamptz;
comment on column public.cameras.paused_at is 'Set when status changes into paused. A heartbeat can confirm the pause only when received at least 45 s later.';
comment on column public.cameras.pause_confirmed_at is 'Set by the owning Helper heartbeat at least 45 s after paused_at when the camera is absent from active_camera_ids and failed_camera_ids. Cleared on each transition into paused. Read by commit_camera_stock_review.';

create function public.reset_camera_pause_confirmation() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status='paused' and old.status is distinct from 'paused' then
    new.pause_confirmed_at:=null;
    new.paused_at:=now();
  end if;
  return new;
end $$;
revoke all on function public.reset_camera_pause_confirmation() from public,anon,authenticated;
create trigger camera_pause_confirmation_reset before update of status on public.cameras
  for each row execute function public.reset_camera_pause_confirmation();

alter table public.camera_stock_reviews add column paused_camera_ids uuid[] not null default '{}';
alter table public.camera_stock_reviews alter column expires_at set default (now()+interval '30 minutes');

create function camera_attribution.lock_stock_count_readings(p_org uuid,p_room uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.inference_results ir
    where ir.organization_id=p_org and (ir.source_room_id=p_room or ir.camera_id in
      (select c.id from public.cameras c where c.room_id=p_room and c.organization_id=p_org))
      and ir.status in ('pending','needs_review')
    order by ir.id for update of ir;
  perform 1 from public.camera_events ce
    join public.cameras c on c.id=ce.camera_id and c.organization_id=ce.organization_id
    where c.room_id=p_room and c.organization_id=p_org and ce.status='needs_review'
    order by ce.id for update of ce;
end $$;
revoke all on function camera_attribution.lock_stock_count_readings(uuid,uuid) from public,anon,authenticated,service_role;

create function camera_attribution.close_stock_count_readings(p_org uuid,p_room uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_results integer; v_events integer;
begin
  with locked as (
    select ir.id from public.inference_results ir
    where ir.organization_id=p_org and (ir.source_room_id=p_room or ir.camera_id in
      (select c.id from public.cameras c where c.room_id=p_room and c.organization_id=p_org))
      and ir.status in ('pending','needs_review')
    order by ir.id for update of ir skip locked
  )
  update public.inference_results ir set status='rejected',pending_deltas=null,
    reviewed_by=auth.uid(),reviewed_at=now(),
    summary=coalesce(ir.summary,'{}'::jsonb)||'{"review_resolution":"replaced_by_starting_stock"}'::jsonb
    from locked where ir.id=locked.id;
  get diagnostics v_results=row_count;
  with locked as (
    select ce.id from public.camera_events ce
    join public.cameras c on c.id=ce.camera_id and c.organization_id=ce.organization_id
    where c.room_id=p_room and c.organization_id=p_org and ce.status='needs_review'
    order by ce.id for update of ce skip locked
  )
  update public.camera_events ce set status='rejected',reviewed_by=auth.uid(),reviewed_at=now()
    from locked where ce.id=locked.id;
  get diagnostics v_events=row_count;
  return v_results+v_events;
end $$;
revoke all on function camera_attribution.close_stock_count_readings(uuid,uuid) from public,anon,authenticated,service_role;

create function public.camera_stock_count_preflight(p_camera uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_org uuid:=public.current_organization_id();
  v_camera public.cameras%rowtype;
  v_room public.rooms%rowtype;
  v_box jsonb;
  v_revision text;
  v_waiting jsonb;
  v_waiting_total integer;
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
    or public.role_has_capability(auth.uid(),'vision.accept') is not true
    or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: capability';
  end if;
  select * into v_camera from public.cameras where id=p_camera and organization_id=v_org;
  if not found then raise exception 'not found: camera'; end if;
  select * into v_room from public.rooms where id=v_camera.room_id and organization_id=v_org;
  select bounding_box into v_box from public.zones where camera_id=p_camera and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  v_revision:=public.camera_monitoring_config_revision(v_room.id,v_box);
  with waiting as (
    select 'inference_result'::text kind,ir.id,ir.status,ir.created_at,ir.camera_id
    from public.inference_results ir
    where ir.organization_id=v_org and (ir.source_room_id=v_room.id or ir.camera_id in
      (select c.id from public.cameras c where c.room_id=v_room.id and c.organization_id=v_org))
      and ir.status in ('pending','needs_review')
    union all
    select 'camera_event',ce.id,ce.status::text,ce.created_at,ce.camera_id
    from public.camera_events ce
    join public.cameras c on c.id=ce.camera_id and c.organization_id=ce.organization_id
    where c.room_id=v_room.id and c.organization_id=v_org and ce.status='needs_review'
  )
  select (select count(*)::integer from waiting),
    coalesce((select jsonb_agg(to_jsonb(w) order by w.created_at desc,w.id)
      from (select * from waiting order by created_at desc,id limit 50) w),'[]'::jsonb)
    into v_waiting_total,v_waiting;
  return jsonb_build_object(
    'camera_id',v_camera.id,'camera_status',v_camera.status,
    'helper_linked',exists(select 1 from public.agents a where a.id=v_camera.agent_ref
      and a.organization_id=v_org and a.token_hash is not null and a.status in ('online','offline')),
    'room',case when v_room.id is not null then jsonb_build_object('id',v_room.id,'name',v_room.name,
      'countable',lower(v_room.name) not in ('unassigned','receiving')) end,
    'area_drawn',v_revision is not null,
    'item_count',(select count(*) from public.inventory_items where organization_id=v_org
      and room_id=v_room.id and removed_at is null),'item_limit',500,
    'room_cameras',coalesce((select jsonb_agg(jsonb_build_object('camera_id',c.id,'status',c.status,
      'paused_at',c.paused_at,'pause_confirmed_at',c.pause_confirmed_at,
      'helper_last_heartbeat_at',case when a.status in ('online','offline') then a.last_heartbeat_at end)
      order by c.created_at,c.id) from public.cameras c
      left join public.agents a on a.id=c.agent_ref and a.organization_id=v_org
      where c.organization_id=v_org and c.room_id=v_room.id and c.connection_type not in ('webcam','phone')),'[]'::jsonb),
    'waiting_total',v_waiting_total,'waiting',v_waiting,
    'last_confirmed_at',(select max(created_at) from public.camera_stock_reviews
      where organization_id=v_org and room_id=v_room.id and receipt is not null),
    'auto_apply_policy_bound',exists(select 1 from public.org_settings enabled
      join public.org_settings policy on policy.organization_id=enabled.organization_id
        and policy.key='vision.semantic_accepted_policy'
      where enabled.organization_id=v_org and enabled.key='vision.auto_apply_enabled' and enabled.value='true'::jsonb
        and policy.value->>'config_revision'=v_revision
        and policy.value->>'camera_id' in (select c.id::text from public.cameras c
          where c.organization_id=v_org and c.room_id=v_room.id)),
    'server_now',now());
end $$;
revoke all on function public.camera_stock_count_preflight(uuid) from public,anon;
grant execute on function public.camera_stock_count_preflight(uuid) to authenticated;

create function public.start_camera_stock_count(p_camera uuid,p_discard_waiting boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid:=public.current_organization_id();
  v_camera public.cameras%rowtype;
  v_room public.rooms%rowtype;
  v_room_hint uuid;
  v_box jsonb;
  v_review public.camera_stock_reviews%rowtype;
  v_revision bigint;
  v_count integer;
  v_closed integer;
  v_carried uuid[];
  v_paused uuid[];
  v_paused_ids uuid[];
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
    or public.role_has_capability(auth.uid(),'vision.accept') is not true
    or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: capability';
  end if;
  select room_id into v_room_hint from public.cameras where id=p_camera and organization_id=v_org;
  if not found then raise exception 'not found: camera'; end if;
  if coalesce(p_discard_waiting,false) and v_room_hint is not null then
    perform camera_attribution.lock_stock_count_readings(v_org,v_room_hint);
  end if;
  lock table public.inventory_items in share row exclusive mode;
  select * into v_camera from public.cameras where id=p_camera and organization_id=v_org for update;
  if not found then raise exception 'not found: camera'; end if;
  if v_camera.agent_ref is null then raise exception 'conflict: camera is not linked to a camera computer'; end if;
  if v_camera.status not in ('active','paused') then raise exception 'conflict: camera is not set up for monitoring'; end if;
  select * into v_room from public.rooms where id=v_camera.room_id and organization_id=v_org
    and lower(name) not in ('unassigned','receiving') for update;
  if not found then raise exception 'conflict: put this camera in a room first'; end if;
  perform 1 from public.cameras where room_id=v_room.id and organization_id=v_org order by id for update;
  perform 1 from public.zones where camera_id=p_camera and organization_id=v_org order by id for update;
  select bounding_box into v_box from public.zones where camera_id=p_camera and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  if public.camera_monitoring_config_revision(v_room.id,v_box) is null then
    raise exception 'conflict: choose the watched area first';
  end if;
  select count(*) into v_count from public.inventory_items where room_id=v_room.id and organization_id=v_org and removed_at is null;
  if v_count=0 then raise exception 'conflict: add the products kept in this room first'; end if;
  if v_count>500 then raise exception 'conflict: this room has more than 500 products'; end if;
  if not coalesce(p_discard_waiting,false) and (
    exists(select 1 from public.inference_results ir where ir.organization_id=v_org
      and (ir.source_room_id=v_room.id or ir.camera_id in
        (select c.id from public.cameras c where c.room_id=v_room.id and c.organization_id=v_org))
      and ir.status in ('pending','needs_review'))
    or exists(select 1 from public.camera_events ce
      join public.cameras c on c.id=ce.camera_id and c.organization_id=ce.organization_id
      where c.room_id=v_room.id and c.organization_id=v_org and ce.status='needs_review')
  ) then raise exception 'conflict: review pending movements first'; end if;
  v_closed:=camera_attribution.close_stock_count_readings(v_org,v_room.id);
  select paused_camera_ids into v_carried from public.camera_stock_reviews
    where organization_id=v_org and room_id=v_room.id and created_by=auth.uid()
      and receipt is null and created_at>now()-interval '2 hours'
    order by created_at desc,id desc limit 1;
  with paused as (
    update public.cameras set status='paused'
    where organization_id=v_org and room_id=v_room.id
      and connection_type not in ('webcam','phone') and status='active'
    returning id
  ) select array_agg(id) into v_paused from paused;
  select coalesce(array_agg(c.id order by c.id),'{}'::uuid[]) into v_paused_ids from public.cameras c
    where c.organization_id=v_org and c.room_id=v_room.id and c.status='paused'
      and c.id=any(coalesce(v_carried,'{}'::uuid[])||coalesce(v_paused,'{}'::uuid[]));
  insert into public.camera_stock_state(room_id,organization_id) values(v_room.id,v_org) on conflict do nothing;
  select inventory_revision into v_revision from public.camera_stock_state where room_id=v_room.id;
  insert into public.camera_stock_reviews(organization_id,room_id,camera_id,agent_ref,inventory_revision,
    monitoring_revision,created_by,expires_at,paused_camera_ids)
    values(v_org,v_room.id,p_camera,v_camera.agent_ref,v_revision,
      public.camera_monitoring_config_revision(v_room.id,v_box),auth.uid(),now()+interval '30 minutes',v_paused_ids)
    returning * into v_review;
  return jsonb_build_object('ticket_id',v_review.id,'room_id',v_room.id,'room_name',v_room.name,
    'expires_at',v_review.expires_at,'server_now',now(),'paused_camera_ids',v_paused_ids,'closed_readings',v_closed,
    'items',coalesce((select jsonb_agg(jsonb_build_object('inventory_item_id',ii.id,'display_name',ii.display_name,
      'unit',ii.unit,'canonical_unit',ci.unit_of_measure,'quantity_on_hand',ii.quantity_on_hand)
      order by lower(ii.display_name),ii.id) from public.inventory_items ii
      left join public.canonical_items ci on ci.id=ii.canonical_item_id
      where ii.room_id=v_room.id and ii.organization_id=v_org and ii.removed_at is null),'[]'::jsonb));
end $$;
revoke all on function public.start_camera_stock_count(uuid,boolean) from public,anon;
grant execute on function public.start_camera_stock_count(uuid,boolean) to authenticated;

-- No default on the third argument: keep two-argument PostgREST calls unambiguous.
create function public.commit_camera_stock_review(p_ticket uuid,p_lines jsonb,p_accept_unconfirmed boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid:=public.current_organization_id();
  v_review public.camera_stock_reviews%rowtype;
  v_box jsonb;
  v_revision bigint;
  v_receipt jsonb;
  v_line jsonb;
  v_item uuid;
  v_count integer;
  v_counted jsonb;
  v_closed integer;
  v_unconfirmed integer;
  v_waited boolean;
  v_pause_unconfirmed boolean:=false;
begin
  if v_org is null or public.role_has_capability(auth.uid(),'inventory.adjust') is not true
    or public.role_has_capability(auth.uid(),'vision.accept') is not true
    or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: capability';
  end if;
  select * into v_review from public.camera_stock_reviews where id=p_ticket and organization_id=v_org for update;
  if not found then raise exception 'not found: stock review'; end if;
  if v_review.receipt is not null then return v_review.receipt||'{"replayed":true}'::jsonb; end if;
  if v_review.expires_at<=clock_timestamp() then raise exception 'conflict: stock review expired'; end if;
  perform camera_attribution.lock_stock_count_readings(v_org,v_review.room_id);
  lock table public.inventory_items in share row exclusive mode;
  perform 1 from public.cameras where id=v_review.camera_id and organization_id=v_org
    and agent_ref=v_review.agent_ref and status='paused' for update;
  if not found then raise exception 'conflict: camera changed; count again'; end if;
  perform 1 from public.rooms where id=v_review.room_id and organization_id=v_org
    and id=(select room_id from public.cameras where id=v_review.camera_id and organization_id=v_org) for update;
  if not found then raise exception 'conflict: camera changed; count again'; end if;
  perform 1 from public.zones where camera_id=v_review.camera_id and organization_id=v_org order by id for update;
  select bounding_box into v_box from public.zones where camera_id=v_review.camera_id and organization_id=v_org
    and label='Inventory area' order by created_at,id limit 1;
  if public.camera_monitoring_config_revision(v_review.room_id,v_box) is distinct from v_review.monitoring_revision then
    raise exception 'conflict: watched area changed; count again';
  end if;
  select inventory_revision into v_revision from public.camera_stock_state where room_id=v_review.room_id for update;
  if v_revision is distinct from v_review.inventory_revision then raise exception 'conflict: stock changed; count again'; end if;
  select count(*)::integer,bool_and(coalesce(c.paused_at,'-infinity'::timestamptz)<=clock_timestamp()-interval '3 minutes')
    into v_unconfirmed,v_waited from public.cameras c
    join public.agents a on a.id=c.agent_ref and a.organization_id=v_org
    where c.organization_id=v_org and c.room_id=v_review.room_id and c.connection_type not in ('webcam','phone')
      and c.status='paused' and c.pause_confirmed_at is null and a.status in ('online','offline')
      and a.last_heartbeat_at>clock_timestamp()-interval '3 minutes';
  if v_unconfirmed>0 then
    if p_accept_unconfirmed is true and v_waited then v_pause_unconfirmed:=true;
    else raise exception 'conflict: camera has not confirmed the pause'; end if;
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' then
    raise exception 'invalid: confirm every current item once';
  end if;
  select count(*) into v_count from public.inventory_items
    where room_id=v_review.room_id and organization_id=v_org and removed_at is null;
  if jsonb_array_length(p_lines) not between 1 and 500 or jsonb_array_length(p_lines)<>v_count then
    raise exception 'invalid: confirm every current item once';
  end if;
  for v_line in select * from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(v_line) is distinct from 'object' then raise exception 'invalid: count line'; end if;
    if jsonb_typeof(v_line->'inventory_item_id') is distinct from 'string'
      or (v_line - 'inventory_item_id' - 'counted_quantity' - 'keep_recorded')<>'{}'::jsonb
      or (v_line ? 'counted_quantity')=(v_line ? 'keep_recorded') then
      raise exception 'invalid: count line';
    end if;
    if v_line ? 'counted_quantity' then
      if jsonb_typeof(v_line->'counted_quantity') is distinct from 'number' then raise exception 'invalid: count line'; end if;
    elsif v_line->'keep_recorded' is distinct from 'true'::jsonb then raise exception 'invalid: count line';
    end if;
    begin v_item:=(v_line->>'inventory_item_id')::uuid;
    exception when invalid_text_representation then raise exception 'invalid: count line'; end;
  end loop;
  if (select count(distinct (line->>'inventory_item_id')::uuid) from jsonb_array_elements(p_lines) line)<>v_count
    or exists(select 1 from jsonb_array_elements(p_lines) line where not exists(
      select 1 from public.inventory_items ii where ii.id=(line->>'inventory_item_id')::uuid
        and ii.room_id=v_review.room_id and ii.organization_id=v_org and ii.removed_at is null)) then
    raise exception 'invalid: confirm every current item once';
  end if;
  select jsonb_agg(line order by ordinal) into v_counted
    from jsonb_array_elements(p_lines) with ordinality x(line,ordinal) where line ? 'counted_quantity';
  if v_counted is null then raise exception 'invalid: count at least one item'; end if;
  v_closed:=camera_attribution.close_stock_count_readings(v_org,v_review.room_id);
  if v_review.expires_at<=clock_timestamp() then raise exception 'conflict: stock review expired'; end if;
  v_receipt:=public.commit_scan_count(v_review.room_id,'camera-stock:'||p_ticket::text,v_counted);
  update public.camera_stock_state set capture_epoch=gen_random_uuid() where room_id=v_review.room_id;
  v_receipt:=v_receipt||jsonb_build_object('ticket_id',p_ticket,'replayed',false,
    'kept_count',v_count-jsonb_array_length(v_counted),'closed_readings',v_closed,
    'paused_camera_ids',v_review.paused_camera_ids,'pause_unconfirmed',v_pause_unconfirmed);
  update public.camera_stock_reviews set receipt=v_receipt where id=p_ticket;
  return v_receipt;
end $$;
revoke all on function public.commit_camera_stock_review(uuid,jsonb,boolean) from public,anon;
grant execute on function public.commit_camera_stock_review(uuid,jsonb,boolean) to authenticated;

create or replace function public.commit_camera_stock_review(p_ticket uuid,p_lines jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  return public.commit_camera_stock_review(p_ticket,p_lines,false);
end $$;

notify pgrst, 'reload schema';
commit;

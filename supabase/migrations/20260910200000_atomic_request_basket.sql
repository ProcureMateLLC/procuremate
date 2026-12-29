-- PM-511: one durable transaction for native request basket creation.
alter table public.mobile_write_commits
  drop constraint mobile_write_commits_command_known;
alter table public.mobile_write_commits
  add constraint mobile_write_commits_command_known check (
    command in ('internal_transfer', 'receiving_check_in', 'invoice_approval',
                'inventory_item_create', 'building_create', 'room_create', 'request_create')
  );

create function public.create_request_basket_idempotent(
  p_organization uuid, p_actor uuid, p_request_id text,
  p_input jsonb, p_lines jsonb, p_skipped jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_claim uuid; v_receipt jsonb; v_line jsonb; v_id uuid;
  v_count integer := 0; v_submitter text; v_note text; v_ids uuid[] := '{}';
  v_from uuid; v_home uuid; v_hub uuid; v_owner uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  select coalesce(nullif(name, ''), email), home_location_id into v_submitter, v_home
    from public.users where id=p_actor and organization_id=p_organization and removed_at is null;
  if not found then raise exception 'forbidden: request actor'; end if;
  if p_request_id is null or btrim(p_request_id)='' or length(p_request_id)>200
    or jsonb_typeof(p_input) is distinct from 'object'
    or jsonb_typeof(p_lines) is distinct from 'array'
    or jsonb_typeof(p_skipped) is distinct from 'array' then
    raise exception 'invalid: request basket';
  end if;
  if jsonb_array_length(p_lines)<1 or jsonb_array_length(p_lines)>50 then
    raise exception 'invalid: request basket size';
  end if;
  v_note := nullif(btrim(p_input->>'note'), '');
  if length(v_note)>500 then raise exception 'invalid: request note'; end if;

  -- Same unique claim mechanism as mobile_write_claim; this trusted service
  -- wrapper has the verified actor explicitly rather than an auth.uid() JWT.
  insert into public.mobile_write_commits(organization_id,command,request_id,committed_by)
    values(p_organization,'request_create',p_request_id,p_actor)
    on conflict(organization_id,command,request_id) do nothing returning id into v_claim;
  if v_claim is null then
    select receipt,committed_by into v_receipt,v_owner from public.mobile_write_commits
      where organization_id=p_organization and command='request_create' and request_id=p_request_id;
    if v_receipt is null then raise exception 'conflict: request in flight'; end if;
    if v_owner is distinct from p_actor or v_receipt->'input' is distinct from p_input then
      raise exception 'conflict: request payload changed';
    end if;
    return (v_receipt->'result') || jsonb_build_object('replayed',true);
  end if;

  v_from := (p_input->>'fromLocationId')::uuid;
  if not exists(select 1 from public.locations where id=v_from and organization_id=p_organization) then
    raise exception 'not found: source building';
  end if;
  select hub_location_id into v_hub from public.organizations where id=p_organization;
  if v_from is not distinct from v_hub or (v_home is not null and v_home is distinct from v_from) then
    raise exception 'forbidden: request source building';
  end if;
  for v_line in select value from jsonb_array_elements(p_lines) loop
    if not exists(select 1 from public.rooms where id=(v_line->>'roomId')::uuid
      and organization_id=p_organization and location_id=v_from and qr_enabled=true) then
      raise exception 'forbidden: request room outside source building';
    end if;
    if (v_line->>'quantity')::integer > 100000 then raise exception 'invalid: request quantity'; end if;
    v_id := public.room_qr_request_stock(
      p_org=>p_organization, p_room_id=>(v_line->>'roomId')::uuid,
      p_canonical_item_id=>nullif(v_line->>'productKey','')::uuid,
      p_display_name=>v_line->>'productName', p_qty=>(v_line->>'quantity')::integer,
      p_submitter=>v_submitter
    );
    update public.stock_requests set requested_by=p_actor, note=v_note
      where id=v_id and organization_id=p_organization;
    v_ids := array_append(v_ids,v_id);
    v_count := v_count + 1;
  end loop;
  v_receipt := jsonb_build_object('input',p_input,'result',
    jsonb_build_object('requested',v_count,'skipped',p_skipped,'noteSaved',v_note is not null,'createdIds',v_ids));
  update public.mobile_write_commits set receipt=v_receipt, completed_at=now()
    where id=v_claim and completed_at is null;
  return (v_receipt->'result') || jsonb_build_object('replayed',false);
end $$;
revoke all on function public.create_request_basket_idempotent(uuid,uuid,text,jsonb,jsonb,jsonb)
  from public, anon, authenticated;
grant execute on function public.create_request_basket_idempotent(uuid,uuid,text,jsonb,jsonb,jsonb)
  to service_role;

notify pgrst, 'reload schema';

-- Resume needs new frame proof; retain ownership and the historical frame/failure.
-- No columns, grants, RLS policies, backfill or table rewrite.
-- Reversible: restore the prior resume_camera_monitoring definition in a new migration.
-- Existing readers ignore the new metadata until the web deployment arrives.
begin;
set local lock_timeout = '10s';

create or replace function public.resume_camera_monitoring(p_camera_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_agent_id uuid;
  v_connection_type public.camera_connection_t;
  v_frame_egress_acknowledged_at timestamptz;
  v_frame_egress_acknowledged_by uuid;
  v_last_seen_at timestamptz;
  v_previous_resume_text text;
  v_previous_resume_at timestamptz;
  v_resume_at timestamptz;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to resume cameras';
  end if;

  select c.agent_ref,
         c.connection_type,
         c.frame_egress_acknowledged_at,
         c.frame_egress_acknowledged_by,
         c.last_seen_at,
         c.device_info->>'monitoring_resumed_at'
    into v_agent_id,
         v_connection_type,
         v_frame_egress_acknowledged_at,
         v_frame_egress_acknowledged_by,
         v_last_seen_at,
         v_previous_resume_text
    from public.cameras c
   where c.id = p_camera_id
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: camera not found in org';
  end if;
  if v_frame_egress_acknowledged_at is null
     or v_frame_egress_acknowledged_by is null then
    raise exception 'forbidden: hosted frame processing must be acknowledged before resume';
  end if;
  if v_agent_id is null then
    if v_connection_type not in ('webcam', 'phone') then
      raise exception 'forbidden: camera helper is not paired to this organization';
    end if;

    perform set_config('procuremate.camera_activation_rpc', '1', true);
    update public.cameras
       set status = 'active'
     where id = p_camera_id
       and organization_id = v_org
       and status is distinct from 'active';
    perform set_config('procuremate.camera_activation_rpc', '', true);
    return;
  end if;

  perform 1
    from public.agents a
   where a.id = v_agent_id
     and a.organization_id = v_org
     and a.token_hash is not null
     and a.status in ('online', 'offline')
   for update;
  if not found then
    raise exception 'forbidden: camera helper is not paired to this organization';
  end if;

  perform 1
    from public.rooms r
   where r.organization_id = v_org
     and r.id = (select room_id from public.cameras where id=p_camera_id and organization_id=v_org)
     and lower(r.name) not in ('unassigned', 'receiving')
   for update;
  if not found then
    raise exception 'conflict: camera must have one monitoring room before it can resume';
  end if;

  perform set_config('procuremate.camera_activation_rpc', '1', true);

  -- Web heartbeat receipt time may be ahead of this database's clock. The
  -- existing frame must never clear its own resume boundary. Also advance the
  -- opaque generation on quick repeated resumes before the clocks catch up.
  if v_previous_resume_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' then
    begin
      v_previous_resume_at := v_previous_resume_text::timestamptz;
      if not isfinite(v_previous_resume_at) then v_previous_resume_at := null; end if;
    exception when invalid_datetime_format or datetime_field_overflow then
      v_previous_resume_at := null;
    end;
  end if;
  v_resume_at := greatest(clock_timestamp(), v_last_seen_at,
    v_previous_resume_at + interval '1 microsecond');

  update public.cameras
     set status = 'active',
         device_info = case when connection_type = 'rtsp' then
           (case when jsonb_typeof(device_info) = 'object' then device_info else '{}'::jsonb end)
           || jsonb_build_object('monitoring_resumed_at', v_resume_at)
         else device_info end
   where id = p_camera_id
     and organization_id = v_org
     and status is distinct from 'active';
  perform set_config('procuremate.camera_activation_rpc', '', true);
end;
$$;

commit;

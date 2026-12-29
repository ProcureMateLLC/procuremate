-- WS6-T3 / D1(a): existing stamps deliberately remain unversioned.
-- This additive migration does not enforce the web's current notice yet.
begin;
set local lock_timeout = '10s';

alter table public.cameras
  add column frame_egress_consent_version text
  constraint cameras_frame_egress_consent_version_format check (
    frame_egress_consent_version is null
    or frame_egress_consent_version ~ '^[a-z0-9][a-z0-9-]{2,63}$'
  );
comment on column public.cameras.frame_egress_consent_version is
  'Which clip notice the person in frame_egress_acknowledged_by confirmed. NULL = recorded before versioning or by a path that showed no versioned notice; the web treats NULL as not confirmed.';

create or replace function public.guard_camera_activation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() = 'authenticated' then
    if tg_op = 'INSERT' then
      new.frame_egress_consent_version := null;
      if new.status = 'active'
         and (
           new.connection_type not in ('webcam', 'phone')
           or new.frame_egress_acknowledged_at is null
           or new.frame_egress_acknowledged_by is distinct from auth.uid()
         ) then
        raise exception 'forbidden: active camera creation requires hosted-frame acknowledgement';
      end if;
      if new.status = 'active' then
        -- The actor proves acknowledgement by supplying its own auth.uid();
        -- the database owns the immutable audit timestamp.
        new.frame_egress_acknowledged_at := now();
      end if;
    elsif (
      (new.status = 'active' and new.status is distinct from old.status)
      or new.frame_egress_acknowledged_at
           is distinct from old.frame_egress_acknowledged_at
      or new.frame_egress_acknowledged_by
           is distinct from old.frame_egress_acknowledged_by
      or new.frame_egress_consent_version
           is distinct from old.frame_egress_consent_version
    ) then
      if coalesce(current_setting('procuremate.camera_activation_rpc', true), '') <> '1' then
        raise exception 'forbidden: camera activation must use the camera setup workflow';
      end if;
      -- One-shot authorization prevents later direct DML in the same
      -- transaction from mutating the acknowledgement audit.
      perform set_config('procuremate.camera_activation_rpc', '', true);
    end if;
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_camera_activation() from public, anon, authenticated;
drop trigger guard_camera_activation_update on public.cameras;
create trigger guard_camera_activation_update
before update of status, frame_egress_acknowledged_at,
  frame_egress_acknowledged_by, frame_egress_consent_version on public.cameras
for each row execute function public.guard_camera_activation();

create or replace function public.activate_camera_for_room(
  p_camera_id uuid,
  p_room_id uuid,
  p_label text,
  p_frame_egress_acknowledged boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_agent_id uuid;
  v_camera_status public.camera_status_t;
  v_label text := btrim(coalesce(p_label, ''));
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to activate cameras';
  end if;
  if p_frame_egress_acknowledged is not true then
    raise exception 'invalid: hosted frame processing must be acknowledged';
  end if;
  if v_label = '' then
    raise exception 'invalid: camera name required';
  end if;

  select c.agent_ref, c.status
    into v_agent_id, v_camera_status
    from public.cameras c
   where c.id = p_camera_id
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: camera not found in org';
  end if;
  if v_camera_status not in ('discovered', 'active', 'paused') then
    raise exception 'conflict: camera is not ready for activation';
  end if;
  if v_agent_id is null then
    raise exception 'forbidden: camera helper is not paired to this organization';
  end if;

  -- Keep the paired helper stable through activation. Camera rows are always
  -- locked before agent rows so transport and setup cannot deadlock each other.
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

  perform public.set_room_camera(p_room_id,p_camera_id);

  perform set_config('procuremate.camera_activation_rpc', '1', true);
  update public.cameras
     set label = v_label,
         status = 'active',
         frame_egress_acknowledged_at = now(),
         frame_egress_acknowledged_by = auth.uid(),
         frame_egress_consent_version = null
   where id = p_camera_id
     and organization_id = v_org;
  perform set_config('procuremate.camera_activation_rpc', '', true);
end;
$$;

revoke execute on function public.activate_camera_for_room(uuid, uuid, text, boolean)
  from public, anon;
grant execute on function public.activate_camera_for_room(uuid, uuid, text, boolean)
  to authenticated;

create or replace function public.record_camera_clip_consent(
  p_camera_id uuid,
  p_consent_version text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera public.cameras;
begin
  if auth.uid() is null or v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to confirm camera clips';
  end if;
  if p_consent_version is null or p_consent_version !~ '^[a-z0-9][a-z0-9-]{2,63}$' then
    raise exception 'invalid: unknown camera clip notice version';
  end if;

  select * into v_camera
    from public.cameras
   where id = p_camera_id and organization_id = v_org
   for update;
  if not found then
    raise exception 'forbidden: camera not found in org';
  end if;
  if v_camera.connection_type <> 'rtsp' then
    raise exception 'conflict: this camera does not send clips';
  end if;
  if v_camera.status not in ('active', 'paused') then
    raise exception 'conflict: finish camera setup first';
  end if;

  if v_camera.frame_egress_consent_version is not distinct from p_consent_version
     and v_camera.frame_egress_acknowledged_by is not distinct from auth.uid()
     and v_camera.frame_egress_acknowledged_at is not null then
    return jsonb_build_object(
      'camera_id', v_camera.id,
      'consent_version', v_camera.frame_egress_consent_version,
      'acknowledged_at', v_camera.frame_egress_acknowledged_at
    );
  end if;

  perform set_config('procuremate.camera_activation_rpc', '1', true);
  update public.cameras
     set frame_egress_acknowledged_at = now(),
         frame_egress_acknowledged_by = auth.uid(),
         frame_egress_consent_version = p_consent_version
   where id = p_camera_id and organization_id = v_org
   returning * into v_camera;
  perform set_config('procuremate.camera_activation_rpc', '', true);

  perform public.audit_log_write(
    v_org, auth.uid(), null, 'update', 'camera', p_camera_id::text,
    jsonb_build_object('operation', 'clip_consent', 'consent_version', p_consent_version)
  );
  return jsonb_build_object(
    'camera_id', v_camera.id,
    'consent_version', v_camera.frame_egress_consent_version,
    'acknowledged_at', v_camera.frame_egress_acknowledged_at
  );
end;
$$;

revoke all on function public.record_camera_clip_consent(uuid, text) from public, anon;
grant execute on function public.record_camera_clip_consent(uuid, text) to authenticated;

notify pgrst, 'reload schema';
commit;

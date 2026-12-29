-- Removed cameras retain paused rows for history, but consent cannot restore them.
-- Reversible by restoring the prior function definition; no table rewrite or backfill.
begin;
set local lock_timeout = '10s';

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
  if v_camera.status not in ('active', 'paused')
     or v_camera.device_info->>'removed_at' is not null then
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

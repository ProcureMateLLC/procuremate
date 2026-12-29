-- PM-494: replacement is one guarded transaction. No table rewrite.
-- Reversible: drop this RPC after rolling callers back.
begin;
create function public.replace_camera_for_room(
  p_camera_id uuid,
  p_room_id uuid,
  p_label text,
  p_frame_egress_acknowledged boolean,
  p_expected_camera_id uuid
)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_current uuid;
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to replace cameras';
  end if;
  if p_expected_camera_id is null then
    raise exception 'invalid: the previous camera is required';
  end if;

  perform 1 from public.cameras
   where organization_id = v_org
     and id in (p_camera_id, p_expected_camera_id)
   order by id for update;
  perform 1 from public.agents
   where organization_id = v_org
     and id = (select agent_ref from public.cameras
                where id = p_camera_id and organization_id = v_org)
   for update;
  perform 1 from public.rooms
   where organization_id = v_org and (id = p_room_id or camera_id = p_camera_id)
   order by id for update;

  select camera_id into v_current from public.rooms
   where id = p_room_id and organization_id = v_org;
  if not found then
    raise exception 'forbidden: room not found in org';
  end if;
  -- A lost-response retry must not detach its own successful replacement.
  if v_current is distinct from p_camera_id then
    if v_current is distinct from p_expected_camera_id then
      raise exception 'conflict: camera assignment changed; reopen camera setup';
    end if;
    perform public.set_room_camera(p_room_id, null);
  end if;
  perform public.activate_camera_for_room(
    p_camera_id, p_room_id, p_label, p_frame_egress_acknowledged
  );
end;
$$;
revoke all on function public.replace_camera_for_room(uuid,uuid,text,boolean,uuid)
  from public, anon;
grant execute on function public.replace_camera_for_room(uuid,uuid,text,boolean,uuid)
  to authenticated;
commit;

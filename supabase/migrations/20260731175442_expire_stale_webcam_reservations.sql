-- Empty webcam reservations are leases, not audit history. A terminated web
-- function cannot run its catch cleanup, so expire only rows that never received
-- model output, detections, or a snapshot. Ten minutes is twice the maximum web
-- function execution window and cannot overlap a live request.
create index if not exists camera_events_provisional_expiry_idx
  on public.camera_events (camera_id, created_at)
  where status = 'needs_review'
    and ai_raw_response is null
    and detections is null
    and snapshot_url is null;

create or replace function public.guard_camera_inference_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.camera_events ce
   where ce.camera_id = old.id
     and ce.status = 'needs_review'
     and ce.ai_raw_response is null
     and ce.detections is null
     and ce.snapshot_url is null
     and ce.created_at < now() - interval '10 minutes';

  if exists (
    select 1
      from public.inference_results ir
     where ir.camera_id = old.id
  ) or exists (
    select 1
      from public.camera_events ce
     where ce.camera_id = old.id
  ) then
    raise exception 'conflict: camera has detection history; pause it instead of deleting it';
  end if;
  return old;
end;
$$;

revoke execute on function public.guard_camera_inference_history()
  from public, anon, authenticated;

create or replace function public.guard_room_camera_assignment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_changed boolean :=
    case
      when tg_op = 'INSERT' then new.camera_id is not null
      else new.camera_id is distinct from old.camera_id
    end;
begin
  if tg_op = 'UPDATE'
     and old.camera_id is not null
     and new.camera_id is distinct from old.camera_id then
    delete from public.camera_events ce
     where ce.camera_id = old.camera_id
       and ce.organization_id = old.organization_id
       and ce.status = 'needs_review'
       and ce.ai_raw_response is null
       and ce.detections is null
       and ce.snapshot_url is null
       and ce.created_at < now() - interval '10 minutes';

    if exists (
      select 1
        from public.camera_events ce
       where ce.camera_id = old.camera_id
         and ce.organization_id = old.organization_id
         and ce.status = 'needs_review'
    ) then
      raise exception 'conflict: review this camera''s pending detections before moving or removing it';
    end if;
  end if;

  if v_changed and auth.role() = 'authenticated' then
    if coalesce(current_setting('procuremate.camera_assignment_rpc', true), '') <> '1' then
      raise exception 'forbidden: camera assignment must use the camera setup workflow';
    end if;
    perform set_config('procuremate.camera_assignment_rpc', '', true);
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_room_camera_assignment()
  from public, anon, authenticated;

notify pgrst, 'reload schema';

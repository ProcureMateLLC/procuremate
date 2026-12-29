-- Camera removal must never cascade-delete the detection audit trail. Cameras
-- with history can still be paused and detached; only never-used cameras may be
-- physically deleted.
create or replace function public.guard_camera_inference_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from public.inference_results ir
     where ir.camera_id = old.id
  ) then
    raise exception 'conflict: camera has detection history; pause it instead of deleting it';
  end if;
  return old;
end;
$$;

revoke execute on function public.guard_camera_inference_history()
  from public, anon, authenticated;

drop trigger if exists guard_camera_inference_history_delete on public.cameras;
create trigger guard_camera_inference_history_delete
before delete on public.cameras
for each row execute function public.guard_camera_inference_history();

-- A source room is part of the authorization and inventory-matching snapshot.
-- Keep it available until every hosted request is durably delivered and every
-- delivered result has left the pending/review queue.
create or replace function public.guard_room_pending_inference()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from public.inference_results ir
     where ir.source_room_id = old.id
       and ir.status in ('pending', 'needs_review')
  ) or exists (
    select 1
      from public.hosted_inference_requests hir
     where hir.source_room_id = old.id
       and (
         hir.status <> 'completed'
         or not exists (
           select 1
             from public.inference_results ir
            where ir.organization_id = hir.organization_id
              and ir.camera_id = hir.camera_id
              and ir.agent_request_id = hir.agent_request_id
         )
       )
  ) then
    raise exception 'conflict: review or finish this room''s camera detections before deleting it';
  end if;
  return old;
end;
$$;

revoke execute on function public.guard_room_pending_inference()
  from public, anon, authenticated;

drop trigger if exists guard_room_pending_inference_delete on public.rooms;
create trigger guard_room_pending_inference_delete
before delete on public.rooms
for each row execute function public.guard_room_pending_inference();

notify pgrst, 'reload schema';

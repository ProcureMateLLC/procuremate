-- Camera deletion no longer requires the review queue to be emptied first.
--
-- Product decision (2026-08-20): an admin must be able to remove a camera even
-- while it still has detections awaiting review. The old guard raised
-- `conflict: review this camera's pending detections before deleting it`,
-- which stranded cameras behind their own review backlog; the UI now warns
-- that pending detections will be discarded instead. `inference_results` rows
-- (and `camera_events` on the webcam path) are `on delete cascade` from
-- `cameras`, so dropping the guard is the whole change — the queue rows go
-- with the camera, exactly as the confirm dialog says.
--
-- The in-flight guard stays: a hosted inference call that is still running or
-- whose durable result has not landed yet is paid, metered work — deletion
-- keeps returning `conflict: camera inference is still processing or awaiting
-- delivery` for the seconds that window lasts.
--
-- Everything else (admin gate, org scoping, lock order, room unlink through
-- the assignment-RPC latch) is unchanged from
-- 20260731172826_camera_agent_inference_transport.sql.

create or replace function public.delete_camera_safely(p_camera_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
begin
  if v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to delete cameras';
  end if;

  perform 1
    from public.cameras c
   where c.id = p_camera_id
     and c.organization_id = v_org
   for update;
  if not found then
    raise exception 'not found: camera';
  end if;

  perform 1
    from public.rooms r
   where r.organization_id = v_org
     and r.camera_id = p_camera_id
   order by r.id
   for update;

  perform 1
    from public.hosted_inference_requests hir
   where hir.organization_id = v_org
     and hir.camera_id = p_camera_id
   order by hir.id
   for update;

  if exists (
    select 1
      from public.hosted_inference_requests hir
     where hir.organization_id = v_org
       and hir.camera_id = p_camera_id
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
    raise exception 'conflict: camera inference is still processing or awaiting delivery';
  end if;

  delete from public.hosted_inference_requests hir
   where hir.organization_id = v_org
     and hir.camera_id = p_camera_id;

  perform set_config('procuremate.camera_assignment_rpc', '1', true);
  update public.rooms
     set camera_id = null
   where organization_id = v_org
     and camera_id = p_camera_id;
  perform set_config('procuremate.camera_assignment_rpc', '', true);

  delete from public.cameras
   where id = p_camera_id
     and organization_id = v_org;
end;
$$;

revoke execute on function public.delete_camera_safely(uuid)
  from public, anon;
grant execute on function public.delete_camera_safely(uuid)
  to authenticated;

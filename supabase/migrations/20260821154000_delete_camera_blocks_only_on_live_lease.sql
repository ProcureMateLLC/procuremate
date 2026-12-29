-- Camera deletion blocks only while a hosted inference call is actually running.
--
-- Root cause (2026-08-21, Nursing AB "Medical" camera): 195 completed
-- `hosted_inference_requests` rows but only 29 matching `inference_results`.
-- The other 166 were quiet checks — Workflow B counted the same stock on both
-- crops, the helper posted a `no_change` result, and `/api/agent/results`
-- acknowledged it WITHOUT inserting a row (by design: quiet checks are
-- telemetry, not review work). The old guard read "completed lease with no
-- result row" as "awaiting delivery" and raised forever, so an admin could
-- never remove a camera that had ever reported a quiet shelf.
--
-- The only thing worth protecting is a paid call that is still in flight. The
-- lease table already encodes that exactly: `status = 'in_progress'` with
-- `expires_at` in the future (`begin_hosted_inference_request` leases for two
-- minutes). Anything else — completed, or an abandoned lease past its expiry —
-- is history and goes with the camera.
--
-- The conflict text changes from "camera inference is still processing or
-- awaiting delivery" to plain language; `fromRpcError` strips the prefix and
-- shows the rest to the admin as the toast detail.
--
-- Everything else (admin gate, org scoping, lock order, room unlink through the
-- assignment-RPC latch) is unchanged from
-- 20260820224500_delete_camera_discards_pending_reviews.sql.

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
       and hir.status = 'in_progress'
       and hir.expires_at > now()
  ) then
    raise exception 'conflict: this camera is in the middle of a detection — try again in a minute';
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

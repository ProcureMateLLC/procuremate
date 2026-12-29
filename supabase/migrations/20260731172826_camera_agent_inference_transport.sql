-- Durable, service-only idempotency for the paid hosted-inference relay. Frames
-- and credentials never enter this table; only request identity, bounded lease
-- state, and normalized provider output are retained.

create table public.hosted_inference_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  agent_id uuid not null
    references public.agents(id) on delete cascade,
  camera_id uuid not null
    references public.cameras(id) on delete restrict,
  -- Historical capture provenance, deliberately not a foreign key: deleting a
  -- room must not rewrite or erase the room UUID attached to a paid inference.
  source_room_id uuid,
  agent_request_id text not null,
  status text not null default 'in_progress'
    check (status in ('in_progress', 'completed')),
  normalized_response jsonb,
  attempt_count integer not null default 1
    check (attempt_count > 0),
  lease_token uuid not null default gen_random_uuid(),
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint hosted_inference_requests_scope_key
    unique (agent_id, camera_id, agent_request_id),
  constraint hosted_inference_requests_response_state_check
    check (
      (status = 'in_progress' and normalized_response is null and completed_at is null)
      or
      (status = 'completed' and normalized_response is not null and completed_at is not null)
    )
);

comment on table public.hosted_inference_requests is
  'Service-only hosted inference request leases and normalized cached responses; never stores frames or credentials.';

create index if not exists hosted_inference_requests_organization_id_idx
  on public.hosted_inference_requests (organization_id);
create index if not exists hosted_inference_requests_agent_id_idx
  on public.hosted_inference_requests (agent_id);
create index if not exists hosted_inference_requests_camera_id_idx
  on public.hosted_inference_requests (camera_id);
create index if not exists hosted_inference_requests_source_room_id_idx
  on public.hosted_inference_requests (source_room_id);
create index if not exists hosted_inference_requests_completed_expiry_idx
  on public.hosted_inference_requests (expires_at, id)
  where status = 'completed';
create index if not exists hosted_inference_requests_completed_created_idx
  on public.hosted_inference_requests (created_at, id)
  where status = 'completed';
create index if not exists hosted_inference_requests_abandoned_idx
  on public.hosted_inference_requests (updated_at, id)
  where status = 'in_progress';

alter table public.hosted_inference_requests enable row level security;

-- No Data API policy exists. Revoke table access explicitly so projects using
-- legacy auto-grant defaults have the same service-only boundary as new ones.
revoke all on table public.hosted_inference_requests
  from public, anon, authenticated, service_role;
grant select, insert, update, delete
  on table public.hosted_inference_requests
  to service_role;

-- Extend the room-safety deletion seam now that the transport table exists.
-- A camera cannot disappear while a paid response is still running or waiting
-- for durable result ingestion.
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
     from public.inference_results ir
     where ir.organization_id = v_org
       and ir.camera_id = p_camera_id
       and ir.status in ('pending', 'needs_review')
  ) then
    raise exception 'conflict: review this camera''s pending detections before deleting it';
  end if;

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

-- Persist an object path and mint signed URLs only at read time. Keep the old
-- column until every deployed consumer has migrated.
alter table public.inference_results
  add column thumbnail_path text;

alter table public.inference_results
  add constraint inference_results_thumbnail_path_object_key_check
  check (
    thumbnail_path is null
    or (
      thumbnail_path = btrim(thumbnail_path)
      and thumbnail_path <> ''
      and left(thumbnail_path, 1) <> '/'
      and thumbnail_path !~* '^[a-z][a-z0-9+.-]*://'
      and thumbnail_path !~ '^//'
      and strpos(thumbnail_path, '?') = 0
      and strpos(thumbnail_path, '#') = 0
      and strpos(thumbnail_path, chr(92)) = 0
      and thumbnail_path !~ '(^|/)\.{1,2}(/|$)'
      and thumbnail_path !~ '[[:cntrl:]]'
    )
  );

-- Atomically claim a short provider-call lease, return an in-flight conflict,
-- replay a completed normalized response, or reclaim an abandoned lease.
drop function if exists public.begin_hosted_inference_request(uuid, uuid, text);
create or replace function public.begin_hosted_inference_request(
  p_agent_id uuid,
  p_camera_id uuid,
  p_agent_request_id text,
  out should_infer boolean,
  out request_status text,
  out normalized_response jsonb,
  out lease_token uuid,
  out retry_after_seconds integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_lease constant interval := interval '2 minutes';
  v_org uuid;
  v_agent_ref uuid;
  v_camera_status public.camera_status_t;
  v_frame_egress_acknowledged_at timestamptz;
  v_frame_egress_acknowledged_by uuid;
  v_room uuid;
  v_request_id uuid;
  v_inserted boolean := false;
  v_status text;
  v_response jsonb;
  v_expires_at timestamptz;
  v_new_token uuid := gen_random_uuid();
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role required';
  end if;
  if p_agent_request_id is null
     or char_length(p_agent_request_id) < 8
     or char_length(p_agent_request_id) > 100 then
    raise exception 'invalid: agent request id must be 8-100 characters';
  end if;

  -- Setup and transport share camera -> agent -> room lock order. These locks
  -- hold the authorization snapshot through durable lease creation.
  select c.organization_id,
         c.agent_ref,
         c.status,
         c.frame_egress_acknowledged_at,
         c.frame_egress_acknowledged_by
    into v_org,
         v_agent_ref,
         v_camera_status,
         v_frame_egress_acknowledged_at,
         v_frame_egress_acknowledged_by
    from public.cameras c
   where c.id = p_camera_id
   for update;
  if not found then
    raise exception 'forbidden: camera not owned by active agent';
  end if;
  if v_agent_ref is distinct from p_agent_id
     or v_camera_status <> 'active'
     or v_frame_egress_acknowledged_at is null
     or v_frame_egress_acknowledged_by is null then
    raise exception 'forbidden: camera not owned by active agent';
  end if;

  perform 1
    from public.agents a
   where a.id = p_agent_id
     and a.organization_id = v_org
     and a.token_hash is not null
     and a.status in ('online', 'offline')
   for update;
  if not found then
    raise exception 'forbidden: agent is not paired';
  end if;

  select r.id
    into v_room
    from public.rooms r
   where r.organization_id = v_org
     and r.camera_id = p_camera_id
     and lower(r.name) not in ('unassigned', 'receiving')
   order by r.id
   for update;
  if not found then
    raise exception 'conflict: camera must have exactly one source room';
  end if;

  insert into public.hosted_inference_requests (
    organization_id,
    agent_id,
    camera_id,
    source_room_id,
    agent_request_id,
    status,
    normalized_response,
    attempt_count,
    lease_token,
    started_at,
    expires_at,
    completed_at,
    updated_at
  )
  values (
    v_org,
    p_agent_id,
    p_camera_id,
    v_room,
    p_agent_request_id,
    'in_progress',
    null,
    1,
    v_new_token,
    now(),
    now() + c_lease,
    null,
    now()
  )
  on conflict (agent_id, camera_id, agent_request_id) do nothing
  returning id into v_request_id;
  v_inserted := found;

  if v_inserted then
    should_infer := true;
    request_status := 'in_progress';
    normalized_response := null;
    lease_token := v_new_token;
    retry_after_seconds := null;
    return;
  end if;

  select hir.id, hir.status, hir.normalized_response, hir.expires_at
    into v_request_id, v_status, v_response, v_expires_at
    from public.hosted_inference_requests hir
   where hir.agent_id = p_agent_id
     and hir.camera_id = p_camera_id
     and hir.agent_request_id = p_agent_request_id
     and hir.organization_id = v_org
   for update;
  if not found then
    raise exception 'conflict: inference request disappeared';
  end if;

  if v_status = 'completed' then
    should_infer := false;
    request_status := 'completed';
    normalized_response := v_response;
    lease_token := null;
    retry_after_seconds := null;
    return;
  end if;
  if v_expires_at > now() then
    should_infer := false;
    request_status := 'in_progress';
    normalized_response := null;
    lease_token := null;
    retry_after_seconds := greatest(
      1,
      least(120, ceil(extract(epoch from (v_expires_at - now())))::integer)
    );
    return;
  end if;

  update public.hosted_inference_requests
     set attempt_count = attempt_count + 1,
         lease_token = v_new_token,
         started_at = now(),
         expires_at = now() + c_lease,
         updated_at = now()
   where id = v_request_id;

  should_infer := true;
  request_status := 'in_progress';
  normalized_response := null;
  lease_token := v_new_token;
  retry_after_seconds := null;
end;
$$;

drop function if exists public.complete_hosted_inference_request(
  uuid,
  uuid,
  text,
  jsonb
);
drop function if exists public.complete_hosted_inference_request(
  uuid,
  uuid,
  text,
  uuid,
  jsonb
);
create or replace function public.complete_hosted_inference_request(
  p_agent_id uuid,
  p_camera_id uuid,
  p_agent_request_id text,
  p_lease_token uuid,
  p_normalized_response jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_retention constant interval := interval '30 days';
  v_request_id uuid;
  v_status text;
  v_response jsonb;
  v_current_token uuid;
  v_updated integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role required';
  end if;
  if p_normalized_response is null then
    raise exception 'invalid: normalized response required';
  end if;
  -- Completion is authorized by the immutable request scope established by
  -- begin. Mutable camera lifecycle changes must not discard a paid response.
  select hir.id, hir.status, hir.normalized_response, hir.lease_token
    into v_request_id, v_status, v_response, v_current_token
    from public.hosted_inference_requests hir
   where hir.agent_id = p_agent_id
     and hir.camera_id = p_camera_id
     and hir.agent_request_id = p_agent_request_id
   for update;
  if not found then
    raise exception 'not found: hosted inference request';
  end if;
  if v_status = 'completed' then
    return v_response;
  end if;
  if p_lease_token is null or p_lease_token is distinct from v_current_token then
    raise exception 'conflict: hosted inference lease is stale';
  end if;

  update public.hosted_inference_requests
     set status = 'completed',
         normalized_response = p_normalized_response,
         completed_at = now(),
         expires_at = now() + c_retention,
         updated_at = now()
   where id = v_request_id
     and lease_token = p_lease_token
     and status = 'in_progress';
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'conflict: hosted inference lease is stale';
  end if;
  return p_normalized_response;
end;
$$;

-- Release a failed provider call immediately so the same stable request ID can
-- reclaim its lease on retry instead of waiting two minutes or creating a
-- second paid request under a fresh ID.
create or replace function public.release_hosted_inference_request(
  p_agent_id uuid,
  p_camera_id uuid,
  p_agent_request_id text,
  p_lease_token uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role required';
  end if;

  update public.hosted_inference_requests
     set expires_at = now(),
         updated_at = now()
   where agent_id = p_agent_id
     and camera_id = p_camera_id
     and agent_request_id = p_agent_request_id
     and lease_token = p_lease_token
     and status = 'in_progress';
end;
$$;

-- Bounded cleanup for an external scheduler/maintenance seam. It deletes at
-- most 1,000 rows per call. Completed cache entries follow their retention
-- expiry; in-progress leases receive a separate abandonment grace.
create or replace function public.cleanup_hosted_inference_requests(
  p_before timestamptz default now(),
  p_limit integer default 500
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_abandonment_grace constant interval := interval '24 hours';
  c_absolute_retention constant interval := interval '180 days';
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_before timestamptz := coalesce(p_before, now());
  v_deleted integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'forbidden: service role required';
  end if;

  with stale as (
    select hir.id
     from public.hosted_inference_requests hir
     where (
       hir.status = 'completed'
       and hir.expires_at < v_before
       and exists (
         select 1
           from public.inference_results ir
          where ir.agent_request_id = hir.agent_request_id
            and ir.camera_id = hir.camera_id
            and ir.organization_id = hir.organization_id
       )
       or (
         hir.status = 'completed'
         and hir.created_at < v_before - c_absolute_retention
       )
     ) or (
       hir.status = 'in_progress'
       and hir.updated_at < v_before - c_abandonment_grace
     )
     order by
       case when hir.status = 'completed' then hir.expires_at else hir.updated_at end,
       hir.id
     limit v_limit
     for update skip locked
  )
  delete from public.hosted_inference_requests hir
   using stale
   where hir.id = stale.id;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke execute on function public.begin_hosted_inference_request(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.begin_hosted_inference_request(uuid, uuid, text)
  to service_role;

revoke execute on function public.complete_hosted_inference_request(uuid, uuid, text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.complete_hosted_inference_request(uuid, uuid, text, uuid, jsonb)
  to service_role;

revoke execute on function public.release_hosted_inference_request(uuid, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.release_hosted_inference_request(uuid, uuid, text, uuid)
  to service_role;

revoke execute on function public.cleanup_hosted_inference_requests(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.cleanup_hosted_inference_requests(timestamptz, integer)
  to service_role;

notify pgrst, 'reload schema';

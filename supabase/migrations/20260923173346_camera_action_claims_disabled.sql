-- PM-554 foundation. Deliberately disabled: no rows/settings are seeded and
-- rollout_enabled() is false. A later reviewed migration must enable it after
-- the versioned helper contract, grouped review UI and physical acceptance exist.
-- Live safety: new private tables/indexes only; no live-table rewrite/backfill.
-- Reversal: restore the three delegated functions to public and revoke the new
-- schema. Preserve action/commit rows once used; dropping them would lose replay
-- protection. Existing unlinked results retain their exact implementation.
begin;
set local lock_timeout = '10s';

create schema camera_attribution;
revoke all on schema camera_attribution from public, anon, authenticated, service_role;
grant usage on schema camera_attribution to authenticated, service_role;

create table camera_attribution.areas (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  room_id uuid not null,
  counting_camera_id uuid not null,
  agent_id uuid not null references public.agents(id),
  configuration_revision text not null check (length(configuration_revision) between 1 and 200),
  coverage_revision uuid not null default gen_random_uuid(),
  authority_epoch bigint not null default 1 check (authority_epoch > 0),
  acceptance_receipt_sha256 text check (acceptance_receipt_sha256 ~ '^[a-f0-9]{64}$'),
  enabled boolean not null default false,
  created_at timestamptz not null default now(),
  unique (id, organization_id, room_id),
  foreign key (room_id, organization_id) references public.rooms(id, organization_id),
  foreign key (counting_camera_id, organization_id) references public.cameras(id, organization_id),
  check (not enabled or acceptance_receipt_sha256 is not null)
);
create unique index camera_area_one_counting_assignment
  on camera_attribution.areas(organization_id, counting_camera_id) where enabled;
create index camera_areas_room on camera_attribution.areas(organization_id, room_id);
create index camera_areas_agent on camera_attribution.areas(agent_id);

create table camera_attribution.actions (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id),
  room_id uuid not null,
  area_id uuid not null,
  authority_epoch bigint not null check (authority_epoch > 0),
  coverage_revision uuid not null,
  primary_result_id uuid not null unique references public.inference_results(id),
  created_at timestamptz not null default now(),
  unique (id, organization_id),
  foreign key (area_id, organization_id, room_id)
    references camera_attribution.areas(id, organization_id, room_id)
);
create index camera_actions_area on camera_attribution.actions(area_id, organization_id, room_id);
create index camera_actions_org on camera_attribution.actions(organization_id);

create table camera_attribution.observations (
  result_id uuid primary key references public.inference_results(id),
  organization_id uuid not null references public.organizations(id),
  action_id uuid not null,
  is_counting boolean not null,
  candidate_sha256 text not null check (candidate_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default now(),
  foreign key (action_id, organization_id) references camera_attribution.actions(id, organization_id)
);
create unique index camera_action_one_counting_observation
  on camera_attribution.observations(action_id) where is_counting;
create index camera_observations_action on camera_attribution.observations(action_id, organization_id);
create index camera_observations_org on camera_attribution.observations(organization_id);

create table camera_attribution.commits (
  action_id uuid primary key,
  organization_id uuid not null references public.organizations(id),
  result_id uuid not null references public.inference_results(id),
  decision_mode text not null check (decision_mode in ('automatic', 'review', 'review_items')),
  decision_sha256 text not null check (decision_sha256 ~ '^[a-f0-9]{64}$'),
  reviewed_by uuid references public.users(id),
  committed_at timestamptz,
  change_ids uuid[] not null default '{}',
  foreign key (action_id, organization_id) references camera_attribution.actions(id, organization_id),
  check ((committed_at is null and cardinality(change_ids) = 0)
    or (committed_at is not null and cardinality(change_ids) > 0))
);
create index camera_commits_org on camera_attribution.commits(organization_id);
create index camera_commits_result on camera_attribution.commits(result_id);
create index camera_commits_reviewer on camera_attribution.commits(reviewed_by);

alter table camera_attribution.areas enable row level security;
alter table camera_attribution.actions enable row level security;
alter table camera_attribution.observations enable row level security;
alter table camera_attribution.commits enable row level security;
create policy tenant_read on camera_attribution.areas for select to authenticated
  using (organization_id = (select public.current_organization_id()));
create policy tenant_read on camera_attribution.actions for select to authenticated
  using (organization_id = (select public.current_organization_id()));
create policy tenant_read on camera_attribution.observations for select to authenticated
  using (organization_id = (select public.current_organization_id()));
create policy tenant_read on camera_attribution.commits for select to authenticated
  using (organization_id = (select public.current_organization_id()));
revoke all on all tables in schema camera_attribution from public, anon, authenticated, service_role;
grant select on all tables in schema camera_attribution to authenticated;

-- No public setting or browser call can activate the unfinished integration.
create function camera_attribution.rollout_enabled() returns boolean
language sql stable set search_path = '' as $$ select false $$;

create function camera_attribution.candidate_hash(p_result public.inference_results)
returns text language sql immutable set search_path = '' as $$
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array(p_result.organization_id, p_result.camera_id,
      p_result.agent_ref, p_result.source_room_id, p_result.agent_request_id,
      pg_catalog.timezone('UTC',p_result.captured_at), p_result.monitoring_config_revision,
      p_result.source_monitoring_box, p_result.catalog_version,
      p_result.catalog_model, p_result.catalog_policy_id,
      p_result.summary->>'contract', p_result.summary->'semantic',
      p_result.summary->>'outcome', p_result.deltas)::text, 'UTF8')), 'hex')
$$;

-- Called only after locking the source result and (when present) its action.
-- Keep the existing inventory -> camera -> room -> zone lock order. Coverage
-- configuration has no client write surface in this disabled foundation.
create function camera_attribution.validate_source(
  p_area camera_attribution.areas, p_result public.inference_results, p_counting boolean
) returns void language plpgsql security definer set search_path = '' as $$
declare v_box jsonb;
begin
  lock table public.inventory_items, public.item_appearances in share row exclusive mode;
  perform 1 from public.cameras c where c.id=p_result.camera_id
    and c.organization_id=p_area.organization_id and c.room_id=p_area.room_id
    and c.agent_ref=p_result.agent_ref and c.status='active' for update;
  if not found then raise exception 'conflict: camera authority changed'; end if;
  perform 1 from public.rooms r where r.id=p_area.room_id
    and r.organization_id=p_area.organization_id
    and pg_catalog.lower(r.name) not in ('unassigned','receiving') for update;
  if not found then raise exception 'conflict: camera room changed'; end if;
  perform 1 from public.zones z where z.camera_id=p_result.camera_id
    and z.organization_id=p_area.organization_id order by z.id for update;
  select z.bounding_box into v_box from public.zones z where z.camera_id=p_result.camera_id
    and z.organization_id=p_area.organization_id and z.label='Inventory area'
    order by z.created_at,z.id limit 1;
  if v_box is null or p_result.source_monitoring_box is distinct from v_box
    or p_result.monitoring_config_revision is distinct from
      public.camera_monitoring_config_revision(p_area.room_id,v_box) then
    raise exception 'conflict: camera configuration changed';
  end if;
  perform 1 from public.agents a where a.id=p_result.agent_ref
    and a.organization_id=p_area.organization_id and a.status in ('online','offline') for share;
  if not found then raise exception 'conflict: camera helper authority changed'; end if;
  if p_result.organization_id is distinct from p_area.organization_id
    or p_result.source_room_id is distinct from p_area.room_id
    or (p_counting and (p_result.camera_id is distinct from p_area.counting_camera_id
      or p_result.agent_ref is distinct from p_area.agent_id
      or p_result.monitoring_config_revision is distinct from p_area.configuration_revision)) then
    raise exception 'conflict: observation is not the counting view';
  end if;
end $$;

-- Internal staging seam for the future versioned transport. The private schema
-- is not exposed by PostgREST. Service authentication is still required for SQL
-- callers. Do not infer a shared action from a timestamp/SKU here.
create function camera_attribution.stage_action(
  p_action uuid, p_area uuid, p_epoch bigint, p_result uuid
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_result public.inference_results; v_area camera_attribution.areas;
  v_action camera_attribution.actions; v_observation camera_attribution.observations;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'forbidden: service role required';
  end if;
  if p_action is null or p_epoch is null or p_epoch <= 0 then
    raise exception 'invalid: action identity and authority epoch required';
  end if;
  select * into v_result from public.inference_results where id=p_result for update;
  if not found then raise exception 'not found: inference result'; end if;
  select * into v_area from camera_attribution.areas where id=p_area;
  if not found or v_area.organization_id is distinct from v_result.organization_id then
    raise exception 'forbidden: coverage area not in result organization';
  end if;
  select * into v_observation from camera_attribution.observations where result_id=p_result;
  if found then
    if v_observation.action_id is distinct from p_action then
      raise exception 'conflict: observation already belongs to another action';
    end if;
    select * into strict v_action from camera_attribution.actions where id=p_action for update;
    if v_action.area_id is distinct from p_area or v_action.authority_epoch is distinct from p_epoch then
      raise exception 'conflict: action provenance changed';
    end if;
    if not exists(select 1 from camera_attribution.commits where action_id=p_action and committed_at is not null)
      and v_observation.candidate_sha256 is distinct from camera_attribution.candidate_hash(v_result) then
      raise exception 'conflict: camera candidate changed';
    end if;
    return p_action;
  end if;
  if v_result.status not in ('pending','needs_review') or exists(
    select 1 from public.inventory_changes where inference_result_id=p_result) then
    raise exception 'conflict: camera result already decided';
  end if;
  if coalesce(v_result.summary->>'contract','') not in ('semantic-v1','text-v1') then
    raise exception 'invalid: attributed camera result requires text provenance';
  end if;
  -- Conflict on the action PK waits for concurrent staging/commit. A secondary
  -- camera may join an existing action but may never create its counting owner.
  if v_result.camera_id=v_area.counting_camera_id then
    insert into camera_attribution.actions(id,organization_id,room_id,area_id,
      authority_epoch,coverage_revision,primary_result_id)
    values(p_action,v_area.organization_id,v_area.room_id,p_area,p_epoch,
      v_area.coverage_revision,p_result) on conflict(id) do nothing;
  end if;
  select * into v_action from camera_attribution.actions where id=p_action for update;
  if not found then raise exception 'conflict: counting action has not arrived'; end if;
  if v_action.organization_id is distinct from v_area.organization_id
    or v_action.area_id is distinct from p_area or v_action.authority_epoch is distinct from p_epoch then
    raise exception 'conflict: action provenance changed';
  end if;
  perform camera_attribution.validate_source(v_area,v_result,v_action.primary_result_id=p_result);
  select * into v_area from camera_attribution.areas where id=p_area for share;
  -- Revalidate after the authority lock as well: even a privileged config edit
  -- that omitted an epoch bump must not race the earlier snapshot.
  perform camera_attribution.validate_source(v_area,v_result,v_action.primary_result_id=p_result);
  if not v_area.enabled or v_area.acceptance_receipt_sha256 is null
    or v_area.authority_epoch is distinct from p_epoch
    or v_area.coverage_revision is distinct from v_action.coverage_revision then
    raise exception 'conflict: coverage authority is not accepted';
  end if;
  insert into camera_attribution.observations(result_id,organization_id,action_id,is_counting,candidate_sha256)
    values(p_result,v_area.organization_id,p_action,v_action.primary_result_id=p_result,
      camera_attribution.candidate_hash(v_result));
  return p_action;
end $$;

-- Keep the existing gate/review implementations once, behind guarded wrappers.
-- Moving them out of public also prevents a direct RPC call around the claim.
alter function public.apply_inference_result(uuid) set schema camera_attribution;
alter function camera_attribution.apply_inference_result(uuid) rename to legacy_apply;
alter function public.approve_inference_result(uuid) set schema camera_attribution;
alter function camera_attribution.approve_inference_result(uuid) rename to legacy_approve;
alter function public.approve_inference_result_items(uuid,jsonb) set schema camera_attribution;
alter function camera_attribution.approve_inference_result_items(uuid,jsonb) rename to legacy_approve_items;

-- True means the attributed result was handled. False delegates an unlinked
-- result unchanged. Lock the result BEFORE checking the link, as staging does,
-- so a registration racing the legacy path cannot bypass the shared claim.
create function camera_attribution.try_apply(p_result uuid,p_mode text,p_items jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_result public.inference_results; v_observation camera_attribution.observations;
  v_action camera_attribution.actions; v_area camera_attribution.areas;
  v_commit camera_attribution.commits; v_changes uuid[]; v_decision text;
begin
  select * into v_result from public.inference_results where id=p_result
    and (auth.role()='service_role' or organization_id=public.current_organization_id()) for update;
  if not found then return false; end if;
  select * into v_observation from camera_attribution.observations where result_id=p_result;
  if not found then return false; end if;
  if p_mode='automatic' then
    if auth.role() is distinct from 'service_role' then raise exception 'forbidden: service role required'; end if;
  elsif auth.uid() is null or public.role_has_capability(auth.uid(),'vision.accept') is not true
    or public.current_organization_id() is distinct from v_result.organization_id then
    raise exception 'forbidden: capability';
  end if;
  -- A retry must preserve a person's rejection, including its reviewer and
  -- timestamp, whether the counting view has committed yet or not.
  if v_result.status='rejected' then
    if p_mode<>'automatic' then
      raise exception 'conflict: camera action was already dismissed or decided';
    end if;
    return true;
  end if;
  select * into strict v_action from camera_attribution.actions
    where id=v_observation.action_id and organization_id=v_result.organization_id for update;
  select * into v_commit from camera_attribution.commits where action_id=v_action.id;
  v_decision := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array(p_mode,p_items)::text,'UTF8')),'hex');
  if v_commit.action_id is not null and v_commit.committed_at is not null then
    if p_result=v_commit.result_id and p_mode=v_commit.decision_mode
      and v_decision is distinct from v_commit.decision_sha256 then
      raise exception 'conflict: action was committed with a different decision';
    end if;
    -- The original immutable ledger IDs remain the receipt after undo. No
    -- mutation of stock, no reopening of the claim, and no lock on sibling rows.
    if p_result<>v_commit.result_id then
      update public.inference_results set status='approved',pending_deltas='[]',deltas='[]',
        summary=coalesce(summary,'{}')||pg_catalog.jsonb_build_object(
          'camera_action_id',v_action.id,'camera_action_primary_result_id',v_commit.result_id,
          'camera_action_change_ids',v_commit.change_ids,'camera_action_replay',true)
        where id=p_result;
    end if;
    return true;
  end if;
  if p_mode<>'automatic' then
    perform camera_attribution.require_reviewable(p_result);
  end if;
  if not camera_attribution.rollout_enabled() then
    if p_mode<>'automatic' then raise exception 'conflict: camera attribution rollout is disabled'; end if;
    update public.inference_results set status='needs_review',
      pending_deltas=coalesce(pending_deltas,deltas,'[]'::jsonb),
      summary=coalesce(summary,'{}')||'{"review_reason":"camera_attribution_disabled"}'::jsonb where id=p_result;
    return true;
  end if;
  if not v_observation.is_counting or p_result<>v_action.primary_result_id then
    if p_mode<>'automatic' then raise exception 'conflict: observation is not the counting view'; end if;
    update public.inference_results set status='needs_review',
      pending_deltas=coalesce(pending_deltas,deltas,'[]'::jsonb),
      summary=coalesce(summary,'{}')||'{"review_reason":"camera_observer_only"}'::jsonb where id=p_result;
    return true;
  end if;
  if v_result.status not in ('pending','needs_review') then
    raise exception 'conflict: camera action was already dismissed or decided';
  end if;
  if v_observation.candidate_sha256 is distinct from camera_attribution.candidate_hash(v_result) then
    raise exception 'conflict: camera candidate changed';
  end if;
  select * into strict v_area from camera_attribution.areas where id=v_action.area_id;
  perform camera_attribution.validate_source(v_area,v_result,true);
  select * into v_area from camera_attribution.areas where id=v_action.area_id for share;
  perform camera_attribution.validate_source(v_area,v_result,true);
  if not v_area.enabled or v_area.acceptance_receipt_sha256 is null
    or v_area.authority_epoch is distinct from v_action.authority_epoch
    or v_area.coverage_revision is distinct from v_action.coverage_revision then
    raise exception 'conflict: coverage authority changed';
  end if;
  -- The action row serializes different observations; the PK is the durable
  -- claim. Claim BEFORE calling either existing inventory writer.
  insert into camera_attribution.commits(action_id,organization_id,result_id,
    decision_mode,decision_sha256,reviewed_by)
    values(v_action.id,v_result.organization_id,p_result,p_mode,v_decision,
      case when p_mode='automatic' then null else auth.uid() end);
  if p_mode='automatic' then
    perform camera_attribution.legacy_apply(p_result);
  elsif p_mode='review_items' then
    perform camera_attribution.legacy_approve_items(p_result,p_items);
  else
    perform camera_attribution.legacy_approve(p_result);
  end if;
  select coalesce(array_agg(id order by id),'{}'::uuid[]) into v_changes
    from public.inventory_changes where inference_result_id=p_result
      and organization_id=v_result.organization_id;
  if cardinality(v_changes)=0 then
    -- A confidence/policy/coverage abstention consumes no action. The current
    -- multiple_camera_coverage gate remains in legacy_apply, unchanged.
    delete from camera_attribution.commits where action_id=v_action.id and committed_at is null;
  else
    update camera_attribution.commits set change_ids=v_changes,committed_at=now() where action_id=v_action.id;
    update public.inference_results set summary=coalesce(summary,'{}')||
      pg_catalog.jsonb_build_object('camera_action_id',v_action.id,'camera_action_change_ids',v_changes)
      where id=p_result;
  end if;
  return true;
end $$;

create function public.apply_inference_result(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not camera_attribution.try_apply(p_result,'automatic',null) then
    perform camera_attribution.legacy_apply(p_result);
  end if;
end $$;

-- A policy/setup refusal is not a product-identification question. Enforce
-- this at both review RPCs, including direct authenticated clients. Unknown
-- future reasons fail closed until their review semantics are implemented.
create function camera_attribution.require_reviewable(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_reason text;
begin
  select summary->>'review_reason' into v_reason from public.inference_results
    where id=p_result and organization_id=public.current_organization_id()
      and status='needs_review' for update;
  if v_reason is not null and v_reason<>''
    and v_reason not in ('action_unknown','product_identity_ambiguous','product_size_unreadable') then
    raise exception 'conflict: camera review requires setup or a current stock check';
  end if;
end $$;

create function public.approve_inference_result(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not camera_attribution.try_apply(p_result,'review',null) then
    perform camera_attribution.require_reviewable(p_result);
    -- Match automatic application and attributed review: inventory before
    -- camera/room. Otherwise an unlinked review can hold the camera while
    -- waiting for inventory held by an attributed action waiting for camera.
    lock table public.inventory_items, public.item_appearances in share row exclusive mode;
    perform camera_attribution.legacy_approve(p_result);
  end if;
end $$;
create function public.approve_inference_result_items(p_result uuid,p_items jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not camera_attribution.try_apply(p_result,'review_items',p_items) then
    perform camera_attribution.require_reviewable(p_result);
    lock table public.inventory_items, public.item_appearances in share row exclusive mode;
    perform camera_attribution.legacy_approve_items(p_result,p_items);
  end if;
end $$;
revoke all on all functions in schema camera_attribution from public,anon,authenticated,service_role;
grant execute on function camera_attribution.stage_action(uuid,uuid,bigint,uuid) to service_role;
revoke all on function public.apply_inference_result(uuid) from public,anon,authenticated,service_role;
grant execute on function public.apply_inference_result(uuid) to service_role;
revoke all on function public.approve_inference_result(uuid) from public,anon,authenticated,service_role;
grant execute on function public.approve_inference_result(uuid) to authenticated;
revoke all on function public.approve_inference_result_items(uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.approve_inference_result_items(uuid,jsonb) to authenticated;

comment on schema camera_attribution is
  'PM-554 disabled foundation. Not exposed by PostgREST. Preserve consumed action claims after undo.';
notify pgrst, 'reload schema';
commit;

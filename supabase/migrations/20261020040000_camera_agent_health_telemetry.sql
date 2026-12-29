-- Approved on 2026-10-19: hourly camera/Helper health, lifecycle history,
-- all-org Gemini daily totals (WS12-D1), and org-scoped placement totals (WS11-D3).
-- Additive only: no backfill, no table rewrite. Nullable agent columns are metadata
-- only; a bounded lock timeout protects the live heartbeat/authentication table.
-- Reversal: a forward anti-migration drops these new functions and private tables;
-- drop the agent columns only after their writers/readers stop using them.
-- Current recognition state remains in agent_health; this is the only counter history.
begin;
set local lock_timeout = '10s';

alter table public.agents add column last_stopped_at timestamptz, add column last_stop_reason text;
alter table public.agents add constraint agents_last_stop_reason_check
  check (last_stop_reason is null or last_stop_reason in
    ('app_quit','update','restart','system_shutdown','user_logoff','signal','unknown')) not valid;
alter table public.agents validate constraint agents_last_stop_reason_check;

create table public.agent_health_hourly (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  hour timestamptz not null,
  counters jsonb not null default '{}' check (jsonb_typeof(counters)='object'),
  updated_at timestamptz not null default now(),
  constraint agent_health_hourly_agent_hour_key unique(agent_id,hour)
);
create index agent_health_hourly_org_hour on public.agent_health_hourly(organization_id,hour desc);
create index agent_health_hourly_hour on public.agent_health_hourly(hour);

create table public.camera_health_hourly (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  camera_id uuid not null,
  agent_id uuid not null references public.agents(id) on delete cascade,
  hour timestamptz not null,
  counters jsonb not null default '{}' check (jsonb_typeof(counters)='object'),
  updated_at timestamptz not null default now(),
  constraint camera_health_hourly_camera_agent_hour_key unique(camera_id,agent_id,hour),
  constraint camera_health_hourly_camera_org_fkey foreign key(camera_id,organization_id)
    references public.cameras(id,organization_id) on delete cascade
);
create index camera_health_hourly_org_hour on public.camera_health_hourly(organization_id,hour desc);
create index camera_health_hourly_hour on public.camera_health_hourly(hour);
create index camera_health_hourly_agent on public.camera_health_hourly(agent_id);

create table public.agent_lifecycle_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  run_id uuid not null,
  kind text not null check (kind in ('started','stopped')),
  reason text check (reason in ('app_quit','update','restart','system_shutdown','user_logoff','signal','unknown')),
  previous_exit jsonb check (previous_exit is null or (jsonb_typeof(previous_exit)='object' and pg_column_size(previous_exit)<=2048)),
  agent_version text check (agent_version is null or length(agent_version)<=32),
  occurred_at timestamptz not null default now(),
  unique(agent_id,run_id,kind)
);
create index agent_lifecycle_events_org_time on public.agent_lifecycle_events(organization_id,occurred_at desc);

alter table public.agent_health_hourly enable row level security;
alter table public.camera_health_hourly enable row level security;
alter table public.agent_lifecycle_events enable row level security;
revoke all on table public.agent_health_hourly,public.camera_health_hourly,public.agent_lifecycle_events from public,anon,authenticated;
grant select,insert,update,delete on table public.agent_health_hourly,public.camera_health_hourly,public.agent_lifecycle_events to service_role;
comment on table public.agent_health_hourly is 'Private hourly counter history, written by heartbeat with service role. The planned camera-health cron will read and prune rows older than 90 days; this migration does not schedule pruning.';
comment on table public.camera_health_hourly is 'Private per-camera hourly counter history, written by heartbeat with service role. The planned camera-health cron will read and prune rows older than 90 days; this migration does not schedule pruning.';
comment on table public.agent_lifecycle_events is 'Private fixed-code lifecycle events, written by heartbeat with service role. The planned camera-health cron will read and prune rows older than 90 days; this migration does not schedule pruning.';

create function public.camera_health_counters_valid(p jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p) is distinct from 'object' then false else
    (select count(*)<=64 and coalesce(bool_and(
      key ~ '^[a-z0-9_]{1,64}$' and case when jsonb_typeof(value)='number'
        then (value::text)::numeric between 0 and 10000000
          and trunc((value::text)::numeric)=(value::text)::numeric
        else false end),true)
    from jsonb_each(p))
  end
$$;

create function public.camera_health_merge(p_old jsonb,p_new jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select coalesce(jsonb_object_agg(k,case when right(k,4)='_max'
    then greatest(coalesce((p_old->>k)::bigint,0),coalesce((p_new->>k)::bigint,0))
    else coalesce((p_old->>k)::bigint,0)+coalesce((p_new->>k)::bigint,0) end),'{}'::jsonb)
  from (select jsonb_object_keys(p_old) k union select jsonb_object_keys(p_new)) keys
$$;

create function public.record_agent_health(
  p_agent_id uuid,p_organization_id uuid,p_agent_counters jsonb default null,
  p_camera_counters jsonb default null,p_lifecycle jsonb default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_entry record;
  v_camera uuid;
  v_camera_ids uuid[]:='{}';
  v_run uuid;
  v_kind text;
  v_reason text;
  v_previous jsonb;
  v_version text;
  v_hour timestamptz:=date_trunc('hour',now() at time zone 'UTC') at time zone 'UTC';
  v_cameras integer:=0;
  v_lifecycle integer:=0;
begin
  if p_agent_counters is not null and public.camera_health_counters_valid(p_agent_counters) is not true then
    raise exception 'invalid: agent counters' using errcode='22023';
  end if;
  if p_camera_counters is not null then
    if jsonb_typeof(p_camera_counters) is distinct from 'object' then
      raise exception 'invalid: camera counters' using errcode='22023';
    end if;
    if (select count(*) from jsonb_object_keys(p_camera_counters))>25 then
      raise exception 'invalid: too many camera counters' using errcode='22023';
    end if;
    for v_entry in select * from jsonb_each(p_camera_counters) loop
      begin v_camera:=v_entry.key::uuid;
      exception when invalid_text_representation then
        raise exception 'invalid: camera counter id' using errcode='22023';
      end;
      if v_camera=any(v_camera_ids) then
        raise exception 'invalid: duplicate camera counter id' using errcode='22023';
      end if;
      v_camera_ids:=array_append(v_camera_ids,v_camera);
      if public.camera_health_counters_valid(v_entry.value) is not true then
        raise exception 'invalid: camera counter values' using errcode='22023';
      end if;
    end loop;
  end if;
  if p_lifecycle is not null then
    if jsonb_typeof(p_lifecycle) is distinct from 'object'
      or jsonb_typeof(p_lifecycle->'kind') is distinct from 'string'
      or (p_lifecycle->>'kind') not in ('started','stopped')
      or jsonb_typeof(p_lifecycle->'run_id') is distinct from 'string' then
      raise exception 'invalid: lifecycle' using errcode='22023';
    end if;
    begin v_run:=(p_lifecycle->>'run_id')::uuid;
    exception when invalid_text_representation then raise exception 'invalid: lifecycle run id' using errcode='22023'; end;
    v_kind:=p_lifecycle->>'kind';
    v_reason:=p_lifecycle->>'reason';
    v_previous:=p_lifecycle->'previous_exit';
    v_version:=p_lifecycle->>'agent_version';
    if v_kind='stopped' and (v_reason is null or v_reason not in
      ('app_quit','update','restart','system_shutdown','user_logoff','signal','unknown')) then
      raise exception 'invalid: lifecycle reason' using errcode='22023';
    end if;
    if v_kind='started' and v_previous is not null
      and (jsonb_typeof(v_previous) is distinct from 'object' or pg_column_size(v_previous)>2048) then
      raise exception 'invalid: previous exit' using errcode='22023';
    end if;
    if p_lifecycle ? 'agent_version' and
      (jsonb_typeof(p_lifecycle->'agent_version') is distinct from 'string' or length(v_version)>32) then
      raise exception 'invalid: agent version' using errcode='22023';
    end if;
  end if;
  if not exists(select 1 from public.agents where id=p_agent_id and organization_id=p_organization_id
      and status in ('online','offline')) then
    raise exception 'forbidden: agent not in organization' using errcode='42501';
  end if;
  if p_agent_counters is not null and p_agent_counters<>'{}'::jsonb then
    insert into public.agent_health_hourly(organization_id,agent_id,hour,counters)
      values(p_organization_id,p_agent_id,v_hour,p_agent_counters)
    on conflict(agent_id,hour) do update
      set counters=public.camera_health_merge(agent_health_hourly.counters,excluded.counters),updated_at=now()
      where (select count(*) from jsonb_object_keys(public.camera_health_merge(agent_health_hourly.counters,excluded.counters)))<=128;
  end if;
  if p_camera_counters is not null then
    insert into public.camera_health_hourly(organization_id,camera_id,agent_id,hour,counters)
      select p_organization_id,c.id,p_agent_id,v_hour,entry.value from jsonb_each(p_camera_counters) entry
      join public.cameras c on c.id=entry.key::uuid and c.organization_id=p_organization_id
    on conflict(camera_id,agent_id,hour) do update
      set counters=public.camera_health_merge(camera_health_hourly.counters,excluded.counters),updated_at=now()
      where (select count(*) from jsonb_object_keys(public.camera_health_merge(camera_health_hourly.counters,excluded.counters)))<=128;
    get diagnostics v_cameras=row_count;
  end if;
  if p_lifecycle is not null then
    insert into public.agent_lifecycle_events(organization_id,agent_id,run_id,kind,reason,previous_exit,agent_version)
      values(p_organization_id,p_agent_id,v_run,v_kind,case when v_kind='stopped' then v_reason end,
        case when v_kind='started' then v_previous end,v_version)
    on conflict(agent_id,run_id,kind) do nothing;
    get diagnostics v_lifecycle=row_count;
  end if;
  return jsonb_build_object('cameras_recorded',v_cameras,'lifecycle_recorded',v_lifecycle=1);
end $$;

-- The single cost meter currently excludes Gemini reasoning tokens (X-5 / WS12-D8).
create function public.gemini_vision_daily_totals(p_from timestamptz,p_to timestamptz)
returns table(day_utc date,reads bigint,unpriced_reads bigint,cost_micros bigint)
language sql stable security invoker set search_path = '' as $$
  select (l.occurred_at at time zone 'UTC')::date,count(*),
    count(*) filter(where l.cost_micros is null),coalesce(sum(l.cost_micros),0)::bigint
  from public.ai_call_log l where l.provider='gemini' and l.kind='vision'
    and l.occurred_at>=p_from and l.occurred_at<p_to group by 1
$$;
revoke all on function public.camera_health_counters_valid(jsonb),public.camera_health_merge(jsonb,jsonb),
  public.record_agent_health(uuid,uuid,jsonb,jsonb,jsonb),public.gemini_vision_daily_totals(timestamptz,timestamptz)
  from public,anon,authenticated;
grant execute on function public.camera_health_counters_valid(jsonb),public.camera_health_merge(jsonb,jsonb),
  public.record_agent_health(uuid,uuid,jsonb,jsonb,jsonb),public.gemini_vision_daily_totals(timestamptz,timestamptz) to service_role;

-- Members see only these bounded totals for their own cameras, never raw history.
create function public.camera_placement_summary(p_camera_ids uuid[],p_since timestamptz,p_scene_since timestamptz)
returns table(camera_id uuid,monitored_seconds bigint,windows_inside_palm bigint,windows_rejected bigint,
  reaches_sent bigint,scene_checks_moved bigint,scene_checks_steady bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_org uuid:=public.current_organization_id();
  v_since timestamptz:=greatest(p_since,now()-interval '8 days');
  v_scene_since timestamptz:=greatest(p_scene_since,now()-interval '8 days');
begin
  if v_org is null or p_camera_ids is null or cardinality(p_camera_ids)=0 then return; end if;
  if cardinality(p_camera_ids)>200 then raise exception 'invalid: too many cameras' using errcode='22023'; end if;
  return query
    select c.id,
      coalesce(sum(coalesce((h.counters->>'monitored_seconds')::bigint,0)) filter(where h.hour>=greatest(v_since,area.updated_at)),0)::bigint,
      coalesce(sum(coalesce((h.counters->>'windows_inside_palm')::bigint,0)) filter(where h.hour>=greatest(v_since,area.updated_at)),0)::bigint,
      coalesce(sum(coalesce((h.counters->>'windows_short_candidate')::bigint,0)+coalesce((h.counters->>'windows_shallow_candidate')::bigint,0)) filter(where h.hour>=greatest(v_since,area.updated_at)),0)::bigint,
      coalesce(sum(coalesce((h.counters->>'reaches_sent')::bigint,0)) filter(where h.hour>=greatest(v_since,area.updated_at)),0)::bigint,
      coalesce(sum(coalesce((h.counters->>'scene_checks_moved')::bigint,0)) filter(where h.hour>=greatest(v_scene_since,area.updated_at)),0)::bigint,
      coalesce(sum(coalesce((h.counters->>'scene_checks_steady')::bigint,0)) filter(where h.hour>=greatest(v_scene_since,area.updated_at)),0)::bigint
    from public.cameras c
    left join lateral (
      select z.updated_at from public.zones z where z.camera_id=c.id and z.organization_id=v_org
        and z.label='Inventory area' order by z.created_at,z.id limit 1
    ) area on true
    left join public.camera_health_hourly h on h.organization_id=v_org and h.camera_id=c.id
      and h.hour>=greatest(least(v_since,v_scene_since),coalesce(area.updated_at,'-infinity'::timestamptz))
    where c.organization_id=v_org and c.id=any(p_camera_ids)
    group by c.id;
end $$;
revoke all on function public.camera_placement_summary(uuid[],timestamptz,timestamptz) from public,anon;
grant execute on function public.camera_placement_summary(uuid[],timestamptz,timestamptz) to authenticated;

notify pgrst, 'reload schema';
commit;

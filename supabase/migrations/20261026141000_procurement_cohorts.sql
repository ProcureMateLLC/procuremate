-- PM-676: owner consent and private frozen aggregates. No source processor,
-- financial permission expansion, source retention, or production serving approval.
begin;
set local lock_timeout='3s';
create schema procurement_cohort;
revoke all on schema procurement_cohort from public,anon,authenticated,service_role;
create table procurement_cohort.state (
 singleton boolean primary key default true check(singleton), epoch bigint not null default 0
);
insert into procurement_cohort.state values(true,0);
create table public.procurement_cohort_opt_ins (
 organization_id uuid primary key references public.organizations(id) on delete cascade,
 revision integer not null check(revision>0), opted_in boolean not null default false,
 policy_version text not null check(policy_version='procurement-cohort-local-v1'),
 updated_by uuid references public.users(id) on delete set null,
 updated_at timestamptz not null default clock_timestamp()
);
alter table public.procurement_cohort_opt_ins enable row level security;
revoke all on public.procurement_cohort_opt_ins from public,anon,authenticated,service_role;
grant select on public.procurement_cohort_opt_ins to authenticated,service_role;
create policy cohort_own_owner_read on public.procurement_cohort_opt_ins for select to authenticated
 using (exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
 where u.id=(select auth.uid()) and u.organization_id=procurement_cohort_opt_ins.organization_id
 and u.role='owner' and u.removed_at is null and o.deleted_at is null));

create table procurement_cohort.releases (
 id uuid primary key default gen_random_uuid(),
 vertical text not null, quarter text not null check(quarter~'^20[0-9]{2}-Q[1-4]$'),
 policy_version text not null check(policy_version='procurement-cohort-local-v1'),
 epoch bigint not null, fingerprint text not null, items jsonb not null,
 participant_count integer not null check(participant_count>=22), invalidated_at timestamptz,
 source_revision uuid not null, expires_at timestamptz not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(vertical,quarter)
);
create table procurement_cohort.participants (
 release_id uuid not null references procurement_cohort.releases(id) on delete cascade,
 organization_id uuid not null references public.organizations(id) on delete cascade,
 consent_revision integer not null, lineage_ids uuid[] not null,
 primary key(release_id,organization_id)
);
create table procurement_cohort.audit (
 id bigint generated always as identity primary key,
 event text not null check(event in ('opt_in','withdraw','source_invalidation','build','refresh')),
 organization_id uuid, actor_id uuid, release_id uuid, epoch bigint not null,
 occurred_at timestamptz not null default clock_timestamp()
);
alter table procurement_cohort.state enable row level security;
alter table procurement_cohort.releases enable row level security;
alter table procurement_cohort.participants enable row level security;
alter table procurement_cohort.audit enable row level security;
revoke all on all tables in schema procurement_cohort from public,anon,authenticated,service_role;
revoke all on all sequences in schema procurement_cohort from public,anon,authenticated,service_role;

create function procurement_cohort.deleted_consent() returns trigger
language plpgsql security definer set search_path='' as $$
declare e bigint;
begin
 update procurement_cohort.state set epoch=epoch+1 where singleton returning epoch into e;
 update procurement_cohort.releases r set invalidated_at=clock_timestamp() where exists
  (select 1 from procurement_cohort.participants p where p.release_id=r.id and p.organization_id=old.organization_id);
 insert into procurement_cohort.audit(event,organization_id,epoch) values('withdraw',old.organization_id,e);
 return old;
end $$;
revoke all on function procurement_cohort.deleted_consent() from public,anon,authenticated,service_role;
create trigger cohort_consent_deleted before delete on public.procurement_cohort_opt_ins
 for each row execute function procurement_cohort.deleted_consent();

create function public.mutate_procurement_cohort_consent_v1(p_command jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare u public.users; current public.procurement_cohort_opt_ins; next_row public.procurement_cohort_opt_ins;
 action text; enabled boolean; new_epoch bigint;
begin
 select * into u from public.users where id=auth.uid() and removed_at is null and role='owner';
 if u.id is null then raise exception 'Only the organization owner may change this consent' using errcode='42501'; end if;
 perform 1 from public.organizations where id=u.organization_id and deleted_at is null for update;
 if not found then raise exception 'Organization unavailable' using errcode='42501'; end if;
 action:=p_command->>'action'; enabled:=action='opt_in';
 if jsonb_typeof(p_command) is distinct from 'object' or action is null or action not in ('opt_in','withdraw')
 or (action='withdraw' and p_command-array['action']<>'{}'::jsonb)
 or (enabled and (not(p_command ?& array['action','expectedRevision','policyVersion','consent'])
  or p_command-array['action','expectedRevision','policyVersion','consent']<>'{}'::jsonb
  or p_command->'consent' is distinct from 'true'::jsonb
  or p_command->>'policyVersion' is distinct from 'procurement-cohort-local-v1'
  or jsonb_typeof(p_command->'expectedRevision') is distinct from 'number'
  or p_command->>'expectedRevision'!~'^(0|[1-9][0-9]{0,8})$')) then
  raise exception 'Explicit current policy consent required' using errcode='22023';
 end if;
 select * into current from public.procurement_cohort_opt_ins where organization_id=u.organization_id;
 -- Lost acknowledgments replay the same authorized opt-in; stale conflicting changes fail.
 if enabled and coalesce(current.revision,0)<>(p_command->>'expectedRevision')::int then
  if not(coalesce(current.opted_in,false) and current.revision=(p_command->>'expectedRevision')::int+1) then
   raise exception 'Consent changed; reload' using errcode='40001';
  end if;
 elsif current.opted_in is distinct from enabled then
  update procurement_cohort.state set epoch=epoch+1 where singleton returning epoch into new_epoch;
  insert into public.procurement_cohort_opt_ins(organization_id,revision,opted_in,policy_version,updated_by)
   values(u.organization_id,coalesce(current.revision,0)+1,enabled,'procurement-cohort-local-v1',u.id)
   on conflict(organization_id) do update set revision=excluded.revision,opted_in=excluded.opted_in,
    updated_by=excluded.updated_by,updated_at=clock_timestamp();
  if not enabled then
   update procurement_cohort.releases r set invalidated_at=clock_timestamp() where exists
    (select 1 from procurement_cohort.participants p where p.release_id=r.id and p.organization_id=u.organization_id);
   delete from procurement_cohort.participants where organization_id=u.organization_id;
  end if;
  insert into procurement_cohort.audit(event,organization_id,actor_id,epoch) values(action,u.organization_id,u.id,new_epoch);
 end if;
 select * into next_row from public.procurement_cohort_opt_ins where organization_id=u.organization_id;
 return jsonb_build_object('organizationId',u.organization_id,'revision',coalesce(next_row.revision,0),
  'optedIn',coalesce(next_row.opted_in,false),'policyVersion','procurement-cohort-local-v1','updatedAt',next_row.updated_at);
end $$;
revoke all on function public.mutate_procurement_cohort_consent_v1(jsonb) from public,anon,service_role;
grant execute on function public.mutate_procurement_cohort_consent_v1(jsonb) to authenticated;

create function public.procurement_cohort_epoch_v1() returns text
language sql security definer stable set search_path='' as $$
 select epoch::text from procurement_cohort.state where singleton
$$;
revoke all on function public.procurement_cohort_epoch_v1() from public,anon,authenticated;
grant execute on function public.procurement_cohort_epoch_v1() to service_role;

-- P14 invokes this consumer on a source restriction/withdrawal. It does not own
-- source credentials, source files, policy authorization, or retry/checkpoint state.
create function public.invalidate_procurement_cohort_v1(p_organization_id uuid) returns text
language plpgsql security definer set search_path='' as $$
declare e bigint;
begin
 update procurement_cohort.state set epoch=epoch+1 where singleton returning epoch into e;
 update procurement_cohort.releases r set invalidated_at=clock_timestamp() where exists
  (select 1 from procurement_cohort.participants p where p.release_id=r.id and p.organization_id=p_organization_id);
 delete from procurement_cohort.participants where organization_id=p_organization_id;
 insert into procurement_cohort.audit(event,organization_id,epoch) values('source_invalidation',p_organization_id,e);
 return e::text;
end $$;
revoke all on function public.invalidate_procurement_cohort_v1(uuid) from public,anon,authenticated;
grant execute on function public.invalidate_procurement_cohort_v1(uuid) to service_role;

create function public.publish_procurement_cohort_v1(p_expected_epoch text,p_release jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e bigint; s jsonb; p jsonb; i jsonb; consent public.procurement_cohort_opt_ins;
 previous procurement_cohort.releases; rid uuid; fp text; ids jsonb:='[]'::jsonb;
 q text; qend date; expiry timestamptz;
begin
 select epoch into e from procurement_cohort.state where singleton for update;
 if p_expected_epoch is null or p_expected_epoch<>e::text then raise exception 'Cohort authorization changed' using errcode='40001'; end if;
 if p_release is null or jsonb_typeof(p_release)<>'object' or octet_length(p_release::text)>2000000
 or not(p_release ?& array['policyVersion','quarter','sourceRevision','segments'])
 or p_release-array['policyVersion','quarter','sourceRevision','segments']<>'{}'::jsonb
 or p_release->>'policyVersion' is distinct from 'procurement-cohort-local-v1'
 or jsonb_typeof(p_release->'segments') is distinct from 'array' or jsonb_array_length(p_release->'segments')>11 then
 raise exception 'Invalid bounded cohort release' using errcode='22023'; end if;
 q:=p_release->>'quarter';
 if q is null or q!~'^20[0-9]{2}-Q[1-4]$' then raise exception 'Fixed quarter required' using errcode='22023'; end if;
 qend:=(make_date(left(q,4)::int,(right(q,1)::int-1)*3+1,1)+interval '3 months')::date;
 if qend>current_date then raise exception 'Completed quarter required' using errcode='22023'; end if;
 perform (p_release->>'sourceRevision')::uuid;
 if jsonb_array_length(p_release->'segments')<>(select count(distinct x->>'vertical') from jsonb_array_elements(p_release->'segments') x)
 then raise exception 'Duplicate segment' using errcode='22023'; end if;
 for s in select * from jsonb_array_elements(p_release->'segments') loop
  if jsonb_typeof(s)<>'object' or not(s ?& array['vertical','items','expiresAt','participants'])
   or s-array['vertical','items','expiresAt','participants']<>'{}'::jsonb
   or s->>'vertical' not in ('homeless_shelter','grocery_store','pharmacy','food_bank','medical_clinic','restaurant','nursing_home','hardware','nonprofit','it','other')
   or jsonb_typeof(s->'items') is distinct from 'array' or jsonb_array_length(s->'items') not between 1 and 20
   or jsonb_typeof(s->'participants') is distinct from 'array' or jsonb_array_length(s->'participants') not between 22 and 5000 then
    raise exception 'Invalid cohort segment' using errcode='22023'; end if;
  expiry:=(s->>'expiresAt')::timestamptz;
  if expiry is null or expiry<=clock_timestamp() or expiry>clock_timestamp()+interval '5 minutes' then
   raise exception 'Fresh bounded source authorization required' using errcode='22023'; end if;
  for i in select * from jsonb_array_elements(s->'items') loop
   if jsonb_typeof(i)<>'object' or not(i ?& array['productIds','reason']) or i-array['productIds','reason']<>'{}'::jsonb
    or i->>'reason' is distinct from 'eligible_industry_procurement' or jsonb_typeof(i->'productIds') is distinct from 'array'
    or jsonb_array_length(i->'productIds') not between 1 and 2 then raise exception 'Private fields forbidden in cohort output' using errcode='22023'; end if;
   perform value::uuid from jsonb_array_elements_text(i->'productIds');
  end loop;
  for p in select * from jsonb_array_elements(s->'participants') loop
   if jsonb_typeof(p)<>'object' or not(p ?& array['organizationId','consentRevision','lineageIds'])
    or p-array['organizationId','consentRevision','lineageIds']<>'{}'::jsonb
    or jsonb_typeof(p->'lineageIds') is distinct from 'array' or jsonb_array_length(p->'lineageIds') not between 1 and 5000 then
     raise exception 'Complete private provenance required' using errcode='22023'; end if;
   select c.* into consent from public.procurement_cohort_opt_ins c join public.organizations o on o.id=c.organization_id
    where c.organization_id=(p->>'organizationId')::uuid and o.deleted_at is null and o.vertical::text=s->>'vertical';
   if not found or not consent.opted_in or consent.revision<>(p->>'consentRevision')::int
    or jsonb_typeof(p->'consentRevision') is distinct from 'number' then
    raise exception 'Live organization consent required' using errcode='42501'; end if;
  end loop;
  fp:=md5(jsonb_build_object('items',s->'items','participants',s->'participants','policy',p_release->'policyVersion')::text);
  select * into previous from procurement_cohort.releases where vertical=s->>'vertical' and quarter=q;
  if found then
   -- No differencing API: a quarter cannot be re-released with a changed cohort or
   -- changed items. Only unchanged source-authority refresh is allowed.
   if previous.invalidated_at is not null or previous.fingerprint<>fp then raise exception 'Frozen quarter cannot be replaced' using errcode='40001'; end if;
   rid:=previous.id;
   update procurement_cohort.releases set expires_at=expiry,source_revision=(p_release->>'sourceRevision')::uuid,epoch=e where id=rid;
   insert into procurement_cohort.audit(event,release_id,epoch) values('refresh',rid,e);
  else
   insert into procurement_cohort.releases(vertical,quarter,policy_version,epoch,fingerprint,items,participant_count,source_revision,expires_at)
    values(s->>'vertical',q,p_release->>'policyVersion',e,fp,s->'items',jsonb_array_length(s->'participants'),(p_release->>'sourceRevision')::uuid,expiry) returning id into rid;
   for p in select * from jsonb_array_elements(s->'participants') loop
    insert into procurement_cohort.participants values(rid,(p->>'organizationId')::uuid,(p->>'consentRevision')::int,
     array(select value::uuid from jsonb_array_elements_text(p->'lineageIds')));
   end loop;
   insert into procurement_cohort.audit(event,release_id,epoch) values('build',rid,e);
  end if;
  ids:=ids||jsonb_build_array(rid);
 end loop;
 return jsonb_build_object('releaseIds',ids,'epoch',e::text);
end $$;
revoke all on function public.publish_procurement_cohort_v1(text,jsonb) from public,anon,authenticated;
grant execute on function public.publish_procurement_cohort_v1(text,jsonb) to service_role;

-- Privileged consumer read, never a browser endpoint. Separate reviewed real-data
-- acceptance must be checked by the required application gate before calling it.
create function public.read_procurement_cohort_v1(p_release_id uuid,p_organization_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('releaseId',r.id,'policyVersion',r.policy_version,'quarter',r.quarter,'vertical',r.vertical,
  'expiresAt',r.expires_at,'items',r.items)
 from procurement_cohort.releases r
 join public.organizations viewer on viewer.id=p_organization_id and viewer.deleted_at is null and viewer.vertical::text=r.vertical
 where r.id=p_release_id and r.invalidated_at is null and r.expires_at>statement_timestamp()
 and (select count(*) from procurement_cohort.participants p where p.release_id=r.id)=r.participant_count
 and not exists(select 1 from procurement_cohort.participants p
  left join public.procurement_cohort_opt_ins c on c.organization_id=p.organization_id
  left join public.organizations o on o.id=p.organization_id
  where p.release_id=r.id and (c.organization_id is null or not c.opted_in or c.revision<>p.consent_revision
    or o.deleted_at is not null or o.vertical::text<>r.vertical))
$$;
revoke all on function public.read_procurement_cohort_v1(uuid,uuid) from public,anon,authenticated;
grant execute on function public.read_procurement_cohort_v1(uuid,uuid) to service_role;
commit;

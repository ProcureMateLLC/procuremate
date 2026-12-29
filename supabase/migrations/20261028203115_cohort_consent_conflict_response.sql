-- PM-676: stale consent is a permanent choice conflict, not a transaction retry.
-- Preserve owner authorization, policy, locks, replay, invalidation, audit and grants.
begin;
set local lock_timeout = '10s';

create or replace function public.mutate_procurement_cohort_consent_v1(p_command jsonb) returns jsonb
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
   raise exception 'Consent changed; reload' using errcode='PT409';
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

commit;

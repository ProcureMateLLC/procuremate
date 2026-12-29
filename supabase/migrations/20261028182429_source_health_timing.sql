-- PM-685: measured internal source phases, not inferred provider coverage.
begin;
alter table public.source_intake add column processing_finished_at timestamptz;
alter table public.source_intake add column review_started_at timestamptz;

create function public.source_intake_timing_v1() returns trigger
language plpgsql set search_path='' as $$
declare v_now timestamptz:=clock_timestamp();
begin
 if tg_op='UPDATE' and new.state is not distinct from old.state then return new; end if;
 -- Do not invent an earlier ready time for historical reviews completed now.
 if new.state in ('review','complete') and new.processing_finished_at is null
  and (tg_op='INSERT' or old.state<>'review') then new.processing_finished_at:=v_now; end if;
 if new.state='review' and new.review_started_at is null then new.review_started_at:=v_now; end if;
 return new;
end $$;
revoke all on function public.source_intake_timing_v1() from public,anon,authenticated,service_role;
create trigger source_intake_timing before insert or update of state on public.source_intake
 for each row execute function public.source_intake_timing_v1();

create function public.source_health_v2() returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); v_now timestamptz:=clock_timestamp();
begin
 if auth.role() is distinct from 'authenticated' or not exists(
  select 1 from public.users u join public.organizations o on o.id=u.organization_id
  join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
  where u.id=auth.uid() and u.organization_id=v_org and u.role in ('owner','manager')
   and u.removed_at is null and o.deleted_at is null) then
  raise exception 'forbidden: Source permission required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(jsonb_build_object(
  'id',c.id,'provider',c.provider,'purpose',c.purpose,'status',c.status,
  'lastSuccessAt',c.last_success_at,'sourceEffectiveAt',c.source_effective_at,'lastErrorCode',c.last_error_code,
  'pending',s.pending,'review',s.review,'failed',s.failed,
  'timing',jsonb_build_object('version','source-health-timing-v1','sampledAt',v_now,
   'oldestPendingAt',case when s.pending_at<=v_now then s.pending_at end,
   'oldestReviewAt',case when s.review_at<=v_now then s.review_at end,
   'unmeasuredReview',s.unmeasured_review,
   'latestCompletedAt',case when latest.completed_at<=v_now then latest.completed_at end,
   'intakeToReadyMs',case when latest.processing_finished_at between latest.received_at and v_now
    then extract(epoch from (latest.processing_finished_at-latest.received_at))*1000 end,
   'reviewToCompleteMs',case when latest.completed_at between latest.review_started_at and v_now
    then extract(epoch from (latest.completed_at-latest.review_started_at))*1000 end)
  ) order by c.created_at,c.id)
 from public.source_connections c
 cross join lateral (select
  count(*) filter(where state in ('pending','processing')) pending,
  count(*) filter(where state='review') review,count(*) filter(where state='failed') failed,
  min(received_at) filter(where state in ('pending','processing')) pending_at,
  min(review_started_at) filter(where state='review') review_at,
  count(*) filter(where state='review' and (review_started_at is null or review_started_at>v_now)) unmeasured_review
  from public.source_intake where connection_id=c.id and organization_id=v_org) s
 left join lateral (select received_at,processing_finished_at,review_started_at,completed_at
  from public.source_intake where connection_id=c.id and organization_id=v_org and state='complete'
   and completed_at is not null order by completed_at desc,id limit 1) latest on true
 where c.organization_id=v_org),'[]'::jsonb);
end $$;
revoke all on function public.source_health_v2() from public,anon,authenticated,service_role;
grant execute on function public.source_health_v2() to authenticated;

-- Preserve the exact existing v1 wire; both readers share one authorization/query.
create or replace function public.source_health_v1() returns jsonb
language sql security definer set search_path='' as $$
 select coalesce(jsonb_agg(value-'timing' order by ordinal),'[]'::jsonb)
 from jsonb_array_elements(public.source_health_v2()) with ordinality as rows(value,ordinal)
$$;
revoke all on function public.source_health_v1() from public,anon,authenticated,service_role;
grant execute on function public.source_health_v1() to authenticated;
notify pgrst, 'reload schema';
commit;

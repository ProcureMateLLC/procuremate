-- PM-663 / PM-676: restriction and invalidation acknowledge one transaction.
-- Negative permission consumer only: no cross-business grant or serving activation.
begin;
set local lock_timeout='10s';

create function procurement_cohort.source_restricted() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='DELETE' then
  perform public.invalidate_procurement_cohort_v1(old.organization_id);
  return old;
 end if;
 if (old.own_analytics and not new.own_analytics)
  or (old.own_personalization and not new.own_personalization)
  or (new.status in ('revocation_pending','disconnected') and old.status not in ('revocation_pending','disconnected'))
  or row(old.organization_id,old.operator_id,old.provider,old.purpose,old.account_key,old.consent)
   is distinct from row(new.organization_id,new.operator_id,new.provider,new.purpose,new.account_key,new.consent) then
  perform public.invalidate_procurement_cohort_v1(old.organization_id);
  if new.organization_id<>old.organization_id then
   perform public.invalidate_procurement_cohort_v1(new.organization_id);
  end if;
 end if;
 return new;
end $$;
revoke all on function procurement_cohort.source_restricted() from public,anon,authenticated,service_role;
create trigger source_cohort_restriction after delete or update of
 own_analytics,own_personalization,status,organization_id,operator_id,provider,purpose,account_key,consent
 on public.source_connections for each row execute function procurement_cohort.source_restricted();

commit;

-- PM671: both providers share one per-operator ephemeral-state budget.
-- Use the existing Clover lock key so concurrent starts cannot exceed five.
begin;
create or replace function public.begin_square_oauth_v1(p_state_hash text,p_browser_hash text,p_consent jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'authenticated' or public.is_owner_or_manager() is not true
  or not public.role_has_capability(auth.uid(),'inventory.adjust') or public.current_organization_id() is null then
  raise exception 'forbidden: POS operator required' using errcode='42501';
 end if;
 if p_state_hash is null or p_state_hash!~'^[a-f0-9]{64}$' or p_browser_hash is null or p_browser_hash!~'^[a-f0-9]{64}$'
  or p_consent is null or jsonb_typeof(p_consent) is distinct from 'object'
  or not(p_consent ?& array['version','environment','historyDays','locationIds','ownAnalytics','sourceRights','acknowledged'])
  or p_consent-array['version','environment','historyDays','locationIds','ownAnalytics','sourceRights','acknowledged']<>'{}'::jsonb
  or p_consent->>'version' is distinct from 'square-consent-v1'
  or p_consent->>'environment' not in ('sandbox','production')
  or p_consent->>'environment' is null or p_consent->'historyDays' not in ('0'::jsonb,'30'::jsonb,'90'::jsonb)
  or p_consent->'ownAnalytics' is distinct from 'true'::jsonb or p_consent->'sourceRights' is distinct from 'true'::jsonb
  or p_consent->'acknowledged' is distinct from 'true'::jsonb then
  raise exception 'invalid: Explicit Square source consent required' using errcode='22023';
 end if;
 if jsonb_typeof(p_consent->'locationIds') is distinct from 'array' then raise exception 'invalid: Selected locations required' using errcode='22023'; end if;
 if jsonb_array_length(p_consent->'locationIds') not between 1 and 10
  or exists(select 1 from jsonb_array_elements(p_consent->'locationIds') v where jsonb_typeof(v)<>'string' or (v#>>'{}')!~'^[A-Za-z0-9_-]{1,192}$')
  or (select count(distinct v) from jsonb_array_elements(p_consent->'locationIds') v)<>jsonb_array_length(p_consent->'locationIds') then
  raise exception 'invalid: Unique selected locations required' using errcode='22023'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(auth.uid()::text,670));
 delete from public.pos_oauth_states where expires_at<=clock_timestamp();
 if (select count(*) from public.pos_oauth_states where user_id=auth.uid())>=5 then
  raise exception 'conflict: Too many pending POS authorizations' using errcode='23505';
 end if;
 insert into public.pos_oauth_states(state_hash,browser_hash,organization_id,user_id,provider,consent)
 values(p_state_hash,p_browser_hash,public.current_organization_id(),auth.uid(),'square',p_consent);
end $$;
commit;

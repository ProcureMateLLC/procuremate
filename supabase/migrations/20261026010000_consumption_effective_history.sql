-- PM-661: additive evidence metadata; no stock writer, source intake or cutover activation.
-- Reversal: revert dependent readers before dropping these fields. Dropping loses metadata.
-- Nullable additions and PG17 constant-default metadata avoid a data rewrite.
begin;
set local lock_timeout='3s';
alter table public.inventory_changes
  add column source_effective_at timestamptz,
  add column source_business_date date,
  add column is_historical boolean not null default false,
  add column consumption_subtype text,
  add column consumption_eligible boolean,
  add column consumption_context jsonb;

create function public.consumption_context_valid_v1(v jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare gap jsonb; k text; start_at timestamptz; end_at timestamptz;
begin
 if v is null then return true; end if;
 if jsonb_typeof(v)<>'object' or octet_length(v::text)>262144 then return false; end if;
 for k in select jsonb_object_keys(v) loop
  if k<>all(array['version','sourceKey','evidenceId','ownAnalytics','verifiedFrom','verifiedThrough','interruptions']) then return false; end if;
 end loop;
 if not(v ?& array['version','sourceKey','evidenceId','ownAnalytics','verifiedFrom','verifiedThrough','interruptions'])
  or v->>'version'<>'consumption-coverage-v1'
  or jsonb_typeof(v->'sourceKey')<>'string' or length(v->>'sourceKey') not between 1 and 500
  or jsonb_typeof(v->'evidenceId')<>'string' or length(v->>'evidenceId') not between 1 and 500
  or jsonb_typeof(v->'ownAnalytics')<>'boolean'
  or jsonb_typeof(v->'verifiedFrom')<>'string' or jsonb_typeof(v->'verifiedThrough')<>'string'
  or (v->>'verifiedFrom')!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
  or (v->>'verifiedThrough')!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
  or jsonb_typeof(v->'interruptions')<>'array' then return false; end if;
 if jsonb_array_length(v->'interruptions')>500 then return false; end if;
 start_at:=(v->>'verifiedFrom')::timestamptz; end_at:=(v->>'verifiedThrough')::timestamptz;
 if not isfinite(start_at) or not isfinite(end_at) or start_at>=end_at then return false; end if;
 for gap in select jsonb_array_elements(v->'interruptions') loop
  if jsonb_typeof(gap)<>'object' or not(gap ?& array['from','through','reason']) then return false; end if;
  for k in select jsonb_object_keys(gap) loop
   if k<>all(array['from','through','reason']) then return false; end if;
  end loop;
  if gap->>'reason' not in ('missing_sync','closed','stockout') or jsonb_typeof(gap->'reason')<>'string'
   or jsonb_typeof(gap->'from')<>'string' or jsonb_typeof(gap->'through')<>'string'
   or (gap->>'from')!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
   or (gap->>'through')!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$'
   or (gap->>'from')::timestamptz >= (gap->>'through')::timestamptz then return false; end if;
 end loop;
 return true;
exception when others then return false;
end $$;
revoke all on function public.consumption_context_valid_v1(jsonb) from public,anon,authenticated,service_role;
-- Pure shape validation exposes no rows or authority and must also work for existing service writes.
grant execute on function public.consumption_context_valid_v1(jsonb) to authenticated,service_role;
alter table public.inventory_changes
 add constraint inventory_changes_source_time_finite check(source_effective_at is null or isfinite(source_effective_at)),
 add constraint inventory_changes_source_date_finite check(source_business_date is null or isfinite(source_business_date)),
 add constraint inventory_changes_consumption_subtype check(consumption_subtype is null or consumption_subtype in ('sale','waste','internal_consumption','unknown')),
 add constraint inventory_changes_consumption_context check(public.consumption_context_valid_v1(consumption_context)),
 add constraint inventory_changes_consumption_rights check(consumption_eligible is not true or consumption_context->>'ownAnalytics' is distinct from 'false');

comment on column public.inventory_changes.source_effective_at is 'C01/C08 original source instant, never ingestion time for historical evidence.';
comment on column public.inventory_changes.source_business_date is 'C01 original date-only source value; not an invented observed instant.';
comment on column public.inventory_changes.consumption_context is 'Versioned source coverage attestation. Missing remains unknown. Authenticated ledger writes remain revoked; no certification/import interface is activated here.';
comment on column public.inventory_changes.is_historical is 'Historical evidence is not current stock authority. This metadata does not post, activate or reconcile stock; intake/cutover remains a separate owned transaction.';
commit;

-- Rollout correction for the approved new-product intake in #1143.
-- PostgREST 14 retries SQLSTATE 40001 internally, so an intentionally stale
-- catalog never reaches the web resolver's bounded reload. PT409 returns the
-- conflict over HTTP without replaying the same stale snapshot.
-- See https://supabase.com/kb/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions
-- No matching, grants, stock gates, settings or stored data change.
-- Rollback: revert the web code first, then restore this function from
-- 20261024010000 in a forward migration. Keep camera automatic writes held
-- while old web resolvers are in service.
begin;
set local lock_timeout = '10s';

create or replace function public.resolve_exact_canonical_product(
  p_name text,p_alt_name text,p_vertical public.vertical_t,p_category text,p_unit text,
  p_expected_catalog jsonb default null)
returns table(id uuid,canonical_name text,alt_names text[],category text,unit_of_measure text)
language plpgsql security definer set search_path = '' as $$
declare candidates uuid[]; canonical_id uuid; expected_catalog jsonb; actual_catalog jsonb;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: service role required'; end if;
  if p_vertical is null or coalesce(pg_catalog.length(pg_catalog.btrim(p_name)),0) not between 1 and 200
    or coalesce(public.inventory_product_label_words(p_name),'')=''
    or coalesce(pg_catalog.length(p_alt_name),0)>200
    or coalesce(pg_catalog.length(p_category),0)>120
    or coalesce(pg_catalog.length(pg_catalog.btrim(p_unit)),0) not between 1 and 40 then
    raise exception 'invalid: product identity';
  end if;
  lock table public.canonical_items in share row exclusive mode;
  select array_agg(ci.id) into candidates from public.canonical_items ci where ci.vertical=p_vertical and (
    public.inventory_product_label_words(ci.canonical_name)=public.inventory_product_label_words(p_name)
    or (coalesce(p_alt_name,'')<>'' and public.inventory_product_label_words(ci.canonical_name)=public.inventory_product_label_words(p_alt_name))
    or exists(select 1 from unnest(ci.alt_names) alt where
      public.inventory_product_label_words(alt)=public.inventory_product_label_words(p_name)
      or (coalesce(p_alt_name,'')<>'' and public.inventory_product_label_words(alt)=public.inventory_product_label_words(p_alt_name))));
  if coalesce(cardinality(candidates),0)>1 then raise exception 'conflict: product identity is ambiguous'; end if;
  canonical_id:=candidates[1];
  if canonical_id is null then
    -- A manual caller may have normalized or fuzzy-matched an older catalog.
    -- Do not duplicate that matcher in SQL or insert past a changed snapshot:
    -- ask the caller to reload and run its existing matching rules again.
    if p_expected_catalog is not null then
      if pg_catalog.jsonb_typeof(p_expected_catalog) is distinct from 'array' then
        raise exception 'invalid: catalog snapshot';
      end if;
      -- Sort each snapshot once; scanning the full expected JSON for every row
      -- would hold this global write lock for quadratic work on a large catalog.
      select coalesce(pg_catalog.jsonb_agg(entry order by entry->>'id'),'[]') into expected_catalog
        from pg_catalog.jsonb_array_elements(p_expected_catalog) entry;
      select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id',ci.id,'canonical_name',ci.canonical_name,'alt_names',ci.alt_names,
        'category',ci.category,'unit_of_measure',ci.unit_of_measure) order by ci.id),'[]') into actual_catalog
        from public.canonical_items ci where ci.vertical=p_vertical;
      if expected_catalog is distinct from actual_catalog then
        raise exception using errcode='PT409',message='catalog changed during product resolution';
      end if;
    end if;
    insert into public.canonical_items(canonical_name,alt_names,vertical,category,unit_of_measure)
      values(pg_catalog.btrim(p_name),case when coalesce(pg_catalog.btrim(p_alt_name),'')='' then '{}'::text[]
        else array[pg_catalog.btrim(p_alt_name)] end,p_vertical,p_category,pg_catalog.btrim(p_unit)) returning canonical_items.id into canonical_id;
  end if;
  return query select ci.id,ci.canonical_name,ci.alt_names,ci.category,ci.unit_of_measure
    from public.canonical_items ci where ci.id=canonical_id;
end $$;
revoke all on function public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.resolve_exact_canonical_product(text,text,public.vertical_t,text,text,jsonb) to service_role;

commit;


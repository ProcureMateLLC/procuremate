-- =============================================================================
-- PM-540: watched stores.
--
-- Which stores a workspace wants re-priced on the weekly sweep for one product,
-- and what happened on the last check of each pair. Before this table no sweep
-- kept a per-pair attempt record, so a failed check could only be told apart
-- from a fresh price by guessing.
--
-- The product key mirrors vendor_prices_target_check: the catalog id when the
-- stock row has one (every room shares one watch), else the stock row itself.
-- Exactly one of the two is set.
--
-- Writes: people choose stores through set_price_watches (owner/manager via the
-- existing vendor.manage capability); only the service-role sweep records
-- attempts. Turning a watch off is a soft disable; nothing is deleted.
--
-- New objects only. A forward anti-migration drops
-- public.set_price_watches(uuid, uuid[]) and public.price_watches.
-- =============================================================================

create table if not exists public.price_watches (
  id                     uuid primary key default gen_random_uuid(),
  organization_id        uuid not null references public.organizations(id) on delete cascade,
  canonical_item_id      uuid references public.canonical_items(id) on delete cascade,
  inventory_item_id      uuid references public.inventory_items(id) on delete cascade,
  vendor_id              uuid not null references public.vendors(id) on delete cascade,
  watching               boolean not null default true,
  last_attempt_at        timestamptz,
  last_success_at        timestamptz,
  last_failure_reason    text
                           check (last_failure_reason in ('not_found', 'error', 'credit_exhausted')),
  -- What the last check actually cost (metered micros), so the estimate shown
  -- before someone turns watching on is measured, never invented.
  last_check_cost_micros integer check (last_check_cost_micros >= 0),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint price_watches_target_check
    check (num_nonnulls(canonical_item_id, inventory_item_id) = 1)
);

create unique index if not exists price_watches_product_vendor_key
  on public.price_watches (organization_id, (coalesce(canonical_item_id, inventory_item_id)), vendor_id);
create index if not exists price_watches_due_idx
  on public.price_watches (last_attempt_at nulls first) where watching;

drop trigger if exists trg_price_watches_updated_at on public.price_watches;
create trigger trg_price_watches_updated_at before update on public.price_watches
  for each row execute function public.set_updated_at();

-- --- RLS ---------------------------------------------------------------------
-- Select-only for authenticated, org-scoped. TRUNCATE bypasses RLS, so it is
-- revoked explicitly along with every other write.
alter table public.price_watches enable row level security;

drop policy if exists price_watches_select on public.price_watches;
create policy price_watches_select on public.price_watches
  for select to authenticated using (organization_id = public.current_organization_id());

revoke all on public.price_watches from anon;
revoke insert, update, delete, truncate, references, trigger on public.price_watches from authenticated;

-- --- set_price_watches --------------------------------------------------------
-- "Watch exactly these stores for this product." Setting the whole set (not
-- toggling one pair) makes a retried save a no-op, so a dropped response can
-- never flip a watch the wrong way.
create or replace function public.set_price_watches(p_item uuid, p_vendor_ids uuid[])
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org       uuid := public.current_organization_id();
  v_canonical uuid;
  v_key       uuid;
  v_vendors   uuid[];
  v_watched   uuid[];
begin
  if auth.uid() is null or v_org is null then
    raise exception 'forbidden: active workspace membership required';
  end if;
  if not public.role_has_capability(auth.uid(), 'vendor.manage') then
    raise exception 'forbidden: only an owner or manager can choose which stores to watch';
  end if;
  if p_vendor_ids is null then
    raise exception 'invalid: provide the stores to watch';
  end if;

  v_vendors := array(select distinct v from unnest(p_vendor_ids) v where v is not null);
  if cardinality(v_vendors) > 20 then
    raise exception 'invalid: watch at most 20 stores for one product';
  end if;

  select i.canonical_item_id into v_canonical
    from public.inventory_items i
   where i.id = p_item and i.organization_id = v_org and i.removed_at is null;
  if not found then
    raise exception 'not found: item';
  end if;
  v_key := coalesce(v_canonical, p_item);

  if exists (
    select 1 from unnest(v_vendors) v
     where not exists (select 1 from public.vendors s where s.id = v and s.organization_id = v_org)
  ) then
    raise exception 'invalid: that store is not in your organization';
  end if;

  update public.price_watches w
     set watching = false
   where w.organization_id = v_org
     and coalesce(w.canonical_item_id, w.inventory_item_id) = v_key
     and w.watching
     and w.vendor_id <> all (v_vendors);

  insert into public.price_watches as w (organization_id, canonical_item_id, inventory_item_id, vendor_id)
  select v_org, v_canonical, case when v_canonical is null then p_item end, v
    from unnest(v_vendors) v
  on conflict (organization_id, (coalesce(canonical_item_id, inventory_item_id)), vendor_id)
  do update set watching = true where not w.watching;

  select coalesce(array_agg(w.vendor_id order by w.vendor_id), '{}')
    into v_watched
    from public.price_watches w
   where w.organization_id = v_org
     and coalesce(w.canonical_item_id, w.inventory_item_id) = v_key
     and w.watching;
  return v_watched;
end;
$$;

-- PUBLIC holds EXECUTE on new functions, so revoking from `authenticated`
-- alone would be a no-op: revoke from public/anon, then grant explicitly.
revoke all on function public.set_price_watches(uuid, uuid[]) from public, anon, service_role;
grant execute on function public.set_price_watches(uuid, uuid[]) to authenticated;

notify pgrst, 'reload schema';

-- PM-681: legacy scalar histories cannot express C15 unknown costs or terms.
-- Keep their existing contract/grants and tenant guard; rich history reads the retained evidence.
begin;

create or replace function public.price_history_for_item(
  p_org    uuid,
  p_item   uuid,
  p_since  timestamptz
)
returns table (
  unit_landed_cost numeric,
  pack_size        integer,
  source           text,
  observed_at      timestamptz,
  is_current       boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  -- Service role carries no user id; every signed-in caller is pinned to its
  -- own org, and a caller with no org (removed, deleted org, no users row) is
  -- refused rather than waved through.
  if auth.uid() is not null and p_org is distinct from current_organization_id() then
    raise exception 'forbidden';
  end if;

  return query
    select (p.unit_price + p.shipping / greatest(p.pack_size, 1))::numeric,
           p.pack_size,
           p.source,
           p.quoted_at,
           p.is_current
      from public.vendor_prices p
     where p.organization_id   = p_org
       and p.inventory_item_id = p_item
       and p.quoted_at        >= p_since
       and p.comparison_evidence is null
     order by p.quoted_at desc;
end;
$$;

commit;

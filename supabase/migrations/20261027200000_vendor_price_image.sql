-- PM-520: the retailer's own product photo, carried with the price it came with.
--
-- Zinc's catalogue returns each listing's image, but nothing kept it: a Restock
-- card could only scrape the product page, which retailer bot walls refuse, so
-- every card fell back to its icon. The photo now rides on the vendor_prices row
-- that records the listing, so its provenance is that row's vendor, product page
-- and quote time. It is never a name guess (PM-466).
--
-- A later quote for the same seller, item and product page that brings no photo
-- (the weekly price check, research) keeps the current row's photo, so a re-price
-- does not blank the card. A different page starts without one.
--
-- New column and trigger only. A forward anti-migration drops trigger
-- vendor_prices_carry_image, function public.carry_vendor_price_image() and
-- column public.vendor_prices.image_url.
begin;
set local lock_timeout = '3s';

alter table public.vendor_prices
  add column image_url text
  check (image_url is null or (image_url ~ '^https://' and length(image_url) <= 2048));

comment on column public.vendor_prices.image_url is
  'PM-520: the retailer listing''s own photo (https), from the catalogue that supplied this quote. Null when the source gave none; never a name-based guess (PM-466).';

create function public.carry_vendor_price_image()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.image_url is null and new.source is not null then
    select p.image_url into new.image_url
      from public.vendor_prices p
     where p.organization_id = new.organization_id
       and p.vendor_id = new.vendor_id
       and p.inventory_item_id = new.inventory_item_id
       and p.source = new.source
       and p.is_current
       and p.image_url is not null
     order by p.created_at desc
     limit 1;
  end if;
  return new;
end;
$$;

revoke all on function public.carry_vendor_price_image() from public, anon, authenticated;

create trigger vendor_prices_carry_image
  before insert on public.vendor_prices
  for each row execute function public.carry_vendor_price_image();

commit;

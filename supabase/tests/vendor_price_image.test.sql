-- PM-520: the retailer photo rides on its price row and survives a re-price of the same page.
begin;
\ir setup.sql
select plan(7);

create temp table img as select o.org_id, o.user_id from test_make_org('img-a') o;
alter table img add column item uuid, add column vendor uuid;
do $$
declare v_org uuid := (select org_id from img); l uuid; r uuid; i uuid; v uuid;
begin
  insert into public.locations (organization_id, name) values (v_org, 'Building') returning id into l;
  insert into public.rooms (organization_id, location_id, name) values (v_org, l, 'Pantry') returning id into r;
  insert into public.inventory_items (organization_id, room_id, display_name, quantity_on_hand)
    values (v_org, r, 'Listerine Total Care', 2) returning id into i;
  insert into public.vendors (organization_id, name) values (v_org, 'Target') returning id into v;
  update img set item = i, vendor = v;
end $$;

create function pg_temp.quote(p_source text, p_image text) returns uuid language sql as $$
  insert into public.vendor_prices (organization_id, vendor_id, inventory_item_id, unit_price, pack_size, shipping, source, image_url)
  select org_id, vendor, item, 7.49, 1, 0, p_source, p_image from img returning id
$$;

select throws_ok($$select pg_temp.quote('https://www.target.com/p/a', 'http://images.example/a.jpg')$$,
  '23514', null, 'a plain-http photo is refused by the column check');
select throws_ok($$select pg_temp.quote('https://www.target.com/p/a', 'javascript:alert(1)')$$,
  '23514', null, 'a script url is refused by the column check');

create temp table q(name text primary key, id uuid);
insert into q values ('zinc', pg_temp.quote('https://www.target.com/p/a', 'https://target.scene7.com/is/image/Target/A'));
select is((select image_url from public.vendor_prices where id = (select id from q where name = 'zinc')),
  'https://target.scene7.com/is/image/Target/A', 'the listing photo is stored with its quote');

insert into q values ('reprice', pg_temp.quote('https://www.target.com/p/a', null));
select is((select image_url from public.vendor_prices where id = (select id from q where name = 'reprice')),
  'https://target.scene7.com/is/image/Target/A', 'a photo-less re-price of the same page keeps the photo');
select ok(not (select is_current from public.vendor_prices where id = (select id from q where name = 'zinc')),
  'the older quote is still demoted as before');

insert into q values ('other_page', pg_temp.quote('https://www.target.com/p/b', null));
select is((select image_url from public.vendor_prices where id = (select id from q where name = 'other_page')),
  null, 'a different product page never borrows the photo');

insert into q values ('no_source', pg_temp.quote(null, null));
select is((select image_url from public.vendor_prices where id = (select id from q where name = 'no_source')),
  null, 'a quote with no product page gets no photo');

select * from finish();
rollback;

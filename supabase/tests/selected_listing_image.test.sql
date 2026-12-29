begin;
\ir setup.sql
select no_plan();
-- PM-520: a picked listing keeps the retailer's photo (20261027200100).
create temp table photo_org as select * from test_make_org('selection-photo');
grant select on photo_org to authenticated;
insert into public.vendors(organization_id,name) select org_id,'Amazon' from photo_org;
create function pg_temp.pick(p_extra jsonb) returns jsonb language sql as $$select jsonb_build_object(
  'version','selected-listing-v1','title','Charmin Ultra Soft, 6 Mega Rolls','brand','Charmin','unit','roll','packSize',6,
  'productUrl','https://www.amazon.com/dp/B000000001','packPrice',12,'shipping',null,
  'targetItemId',null,'confirmExisting',false,'vendorId',(select id from public.vendors where organization_id=(select org_id from photo_org))
)||p_extra$$;
create function pg_temp.kept_photo(p_url text) returns text language sql as $$
  select selected_listing->>'imageUrl' from public.item_identifiers
  where selected_listing->'identity'->>'productUrl'=p_url$$;
select test_set_auth_uid((select user_id from photo_org));

select lives_ok($$select public.select_inventory_listing_v1(pg_temp.pick('{"imageUrl":"https://m.media-amazon.com/images/I/a.jpg"}'))$$,
  'a pick with a photo and unknown shipping is accepted');
select is(pg_temp.kept_photo('https://www.amazon.com/dp/B000000001'),'https://m.media-amazon.com/images/I/a.jpg',
  'the photo is kept beside the identity when no price row is written');
select is((select count(*) from public.vendor_prices),0::bigint,'unknown shipping still writes no price row');
select ok((select selected_listing->'identity' ? 'imageUrl' from public.item_identifiers limit 1) is false,
  'the photo is not part of the selected identity');

select lives_ok($$select public.select_inventory_listing_v1(pg_temp.pick('{"imageUrl":"https://m.media-amazon.com/images/I/b.jpg"}'))$$,
  'the same listing with a different photo is not a conflict');
select is(pg_temp.kept_photo('https://www.amazon.com/dp/B000000001'),'https://m.media-amazon.com/images/I/b.jpg',
  'a re-pick with a photo refreshes the kept one');
select lives_ok($$select public.select_inventory_listing_v1(pg_temp.pick('{}'))$$,'the same listing without a photo is accepted');
select is(pg_temp.kept_photo('https://www.amazon.com/dp/B000000001'),'https://m.media-amazon.com/images/I/b.jpg',
  'a re-pick without a photo keeps the earlier one');
select is((select count(*) from public.inventory_items where organization_id=(select org_id from photo_org)),1::bigint,
  're-picks reuse the one item');

select lives_ok($$select public.select_inventory_listing_v1(pg_temp.pick(
  '{"productUrl":"https://www.amazon.com/dp/B000000002","shipping":0,"imageUrl":"https://m.media-amazon.com/images/I/c.jpg"}'))$$,
  'a pick with known shipping is accepted');
select is((select image_url from public.vendor_prices where source='https://www.amazon.com/dp/B000000002'),
  'https://m.media-amazon.com/images/I/c.jpg','the price row carries the photo');

select lives_ok($$select public.select_inventory_listing_v1(pg_temp.pick(
  '{"productUrl":"https://www.amazon.com/dp/B000000003","shipping":0,"imageUrl":"http://images.example.com/a.jpg"}'))$$,
  'an unusable photo is dropped, not refused');
select ok(pg_temp.kept_photo('https://www.amazon.com/dp/B000000003') is null,'no plain-http photo is kept');
select ok((select image_url from public.vendor_prices where source='https://www.amazon.com/dp/B000000003') is null,
  'no plain-http photo on the price row');
select throws_ok($$select public.select_inventory_listing_v1(pg_temp.pick('{"imageUrl":42}'))$$,'22023',
  'invalid: Confirm exact product and units per listing','a non-string photo is refused');
reset role;
select * from finish();
rollback;

\i supabase/tests/setup.sql
begin;
select plan(9);

-- Schema shape
select has_table('public', 'item_identifiers', 'item_identifiers exists');
select has_type('public', 'identifier_type_t', 'enum exists');
select col_is_pk('public', 'item_identifiers', ARRAY['id'], 'id is PK');

-- Constraints
prepare insert_vendor_sku_no_vendor as
  insert into item_identifiers (canonical_item_id, identifier_type, identifier_value, source)
  values (gen_random_uuid(), 'vendor_sku', 'ABC-123', 'test');
select throws_ok(
  'execute insert_vendor_sku_no_vendor',
  '23514', null,
  'vendor_sku without vendor_id violates check constraint'
);

-- Vendor SKU collision across different vendors is allowed
do $$
declare
  ci uuid; v1 uuid; v2 uuid; o uuid;
begin
  insert into canonical_items (canonical_name, vertical, category)
    values ('Gloves', 'other', 'consumable') returning id into ci;
  select org_id into o from test_make_org('Vsku1') limit 1;
  insert into vendors (organization_id, name) values (o, 'V1') returning id into v1;
  insert into vendors (organization_id, name) values (o, 'V2') returning id into v2;
  insert into item_identifiers (canonical_item_id, identifier_type, identifier_value, vendor_id, organization_id, source)
    values (ci, 'vendor_sku', 'SAME-SKU', v1, o, 'test');
  insert into item_identifiers (canonical_item_id, identifier_type, identifier_value, vendor_id, organization_id, source)
    values (ci, 'vendor_sku', 'SAME-SKU', v2, o, 'test');
end $$;
select pass('same vendor_sku value across different vendors allowed');

-- Same vendor twice is rejected by uniqueness
prepare duplicate_vendor_sku as
  insert into item_identifiers (canonical_item_id, identifier_type, identifier_value, vendor_id, organization_id, source)
  select canonical_item_id, identifier_type, identifier_value, vendor_id, organization_id, 'test'
    from item_identifiers where identifier_value = 'SAME-SKU' limit 1;
select throws_ok(
  'execute duplicate_vendor_sku',
  '23505', null,
  'same vendor + value rejected by unique constraint'
);

-- Global identifier with vendor_id is rejected
prepare upc_with_vendor as
  insert into item_identifiers (canonical_item_id, identifier_type, identifier_value, vendor_id, source)
  values (
    (select id from canonical_items limit 1),
    'upc', '012345678901',
    (select id from vendors limit 1),
    'test'
  );
select throws_ok(
  'execute upc_with_vendor',
  '23514', null,
  'global identifier with vendor_id violates check constraint'
);

-- nil_uuid helper returns the expected literal
select is(nil_uuid(), '00000000-0000-0000-0000-000000000000'::uuid, 'nil_uuid returns sentinel');

-- RLS: only a SELECT policy; writes denied by RLS default (no write policy).
-- The redundant all-false "no_direct_writes" guard was removed in 0065.
select policies_are('public', 'item_identifiers',
  ARRAY['item_identifiers_select'],
  'expected RLS policies present');

select * from finish();
rollback;

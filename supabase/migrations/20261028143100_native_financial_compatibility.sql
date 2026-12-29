-- PM-656: preserve allocated-refund error compatibility; distinguish order amendments from positive orders.
begin;
create or replace function public.post_purchase_evidence_v1(p_input jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_user uuid := auth.uid();
  v_hash text;
  v_existing public.purchase_source_claims%rowtype;
  v_claim uuid := gen_random_uuid();
  v_evidence uuid := gen_random_uuid();
  v_projection uuid := gen_random_uuid();
  v_event uuid;
  v_events jsonb := '[]'::jsonb;
  v_receipt jsonb;
  v_fact jsonb; v_alloc jsonb; v_adjust jsonb; v_map jsonb;
  v_amount numeric; v_sum numeric; v_adjust_sum numeric;
  v_quantity_sum numeric;
  v_original public.spend_events%rowtype;
  v_cash_error text;
  v_cash_root uuid; v_cash_balance numeric; v_cash_refunded boolean;
  v_item public.inventory_items%rowtype;
  v_has_previous boolean;
  v_seen text[] := '{}';
  v_date date;
  v_currency text;
  v_key text;
begin
  if v_user is null or v_org is null or auth.role() <> 'authenticated'
    or public.is_owner_or_manager() is not true
    or public.role_has_capability(v_user, 'invoice.confirm') is not true then
    raise exception using errcode = '42501', message = 'Purchase confirmation permission required';
  end if;
  perform public.purchase_assert_object_v1(p_input,
    array['version','source','evidence','businessDate','occurredAt','buyerUserId','eligibility','facts'],
    array['version','source','evidence','businessDate','occurredAt','buyerUserId','eligibility','facts']);
  if p_input->>'version' is distinct from 'restock-v2-binding-2026-10-25-draft.1'
    or jsonb_typeof(p_input->'facts') <> 'array'
    or jsonb_array_length(p_input->'facts') not between 1 and 1000
    or octet_length(p_input::text) > 1048576 then
    raise exception using errcode = '22023', message = 'Unsupported purchase evidence version or size';
  end if;
  perform public.purchase_assert_object_v1(p_input->'source', array['provider','connectionId','objectId','revision'],
    array['provider','connectionId','objectId','revision']);
  -- Provider connections require the verified-connection handoff. No arbitrary tenant/service-role shortcut.
  if p_input#>>'{source,provider}' is distinct from 'manual'
    or p_input#>'{source,connectionId}' is distinct from 'null'::jsonb then
    raise exception using errcode = '22023', message = 'Verified provider connection integration is required';
  end if;
  if coalesce(length(p_input#>>'{source,objectId}'),0) not between 1 and 300
    or coalesce(length(p_input#>>'{source,revision}'),0) not between 1 and 100
    or jsonb_typeof(p_input#>'{source,objectId}') <> 'string'
    or jsonb_typeof(p_input#>'{source,revision}') <> 'string' then
    raise exception using errcode = '22023', message = 'Economic object and revision are required';
  end if;
  perform public.purchase_assert_object_v1(p_input->'evidence', array['documentId','documentType','invoiceId','transformVersion'],
    array['documentId','documentType','invoiceId','transformVersion']);
  if coalesce(length(p_input#>>'{evidence,documentId}'),0) not between 1 and 300
    or coalesce(length(p_input#>>'{evidence,transformVersion}'),0) not between 1 and 100
    or jsonb_typeof(p_input#>'{evidence,documentId}') <> 'string'
    or jsonb_typeof(p_input#>'{evidence,transformVersion}') <> 'string' then
    raise exception using errcode = '22023', message = 'Document provenance required';
  end if;
  perform public.purchase_assert_object_v1(p_input->'eligibility',
    array['ownAnalytics','ownPersonalization','crossOrg','modelTraining'],
    array['ownAnalytics','ownPersonalization','crossOrg','modelTraining']);
  if p_input#>'{eligibility,crossOrg}' is distinct from 'false'::jsonb
    or p_input#>'{eligibility,modelTraining}' is distinct from 'false'::jsonb
    or jsonb_typeof(p_input#>'{eligibility,ownAnalytics}') <> 'boolean'
    or jsonb_typeof(p_input#>'{eligibility,ownPersonalization}') <> 'boolean' then
    raise exception using errcode = '22023', message = 'Unsupported evidence use rights';
  end if;
  if coalesce(p_input->>'businessDate','') !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception using errcode = '22023', message = 'Original business date required';
  end if;
  v_date := (p_input->>'businessDate')::date;
  if p_input->>'occurredAt' is not null and p_input->>'occurredAt' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$' then
    raise exception using errcode = '22023', message = 'Source timestamp must be UTC or unknown';
  end if;
  if p_input#>>'{evidence,invoiceId}' is not null and not exists (
    select 1 from public.invoices where id = (p_input#>>'{evidence,invoiceId}')::uuid and organization_id = v_org) then
    raise exception using errcode = '42501', message = 'Evidence reference unavailable';
  end if;
  if p_input->>'buyerUserId' is not null and not exists (
    select 1 from public.users where id = (p_input->>'buyerUserId')::uuid and organization_id = v_org) then
    raise exception using errcode = '42501', message = 'Buyer reference unavailable';
  end if;
  -- Stable lock order also prevents competing currency metadata on separate objects.
  for v_currency in select distinct value#>>'{money,currency}'
    from jsonb_array_elements(p_input->'facts') order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended(v_org::text || ':purchase-currency:' || v_currency, 0));
  end loop;
  -- Serialize revisions of one economic object, including simultaneous first deliveries.
  perform pg_advisory_xact_lock(hashtextextended(v_org::text || ':manual:' || (p_input#>>'{source,objectId}'), 0));
  v_hash := encode(extensions.digest(p_input::text, 'sha256'), 'hex');
  select * into v_existing from public.purchase_source_claims
    where organization_id = v_org and provider = 'manual' and source_connection_id is null
      and economic_object_id = p_input#>>'{source,objectId}' and revision = p_input#>>'{source,revision}';
  if found then
    if v_existing.payload_hash <> v_hash then
      raise exception using errcode = '23505', message = 'Purchase revision already has different evidence';
    end if;
    return v_existing.receipt;
  end if;
  select exists(select 1 from public.purchase_source_claims where organization_id = v_org
    and provider = 'manual' and economic_object_id = p_input#>>'{source,objectId}') into v_has_previous;
  insert into public.purchase_source_claims(id, organization_id, provider, economic_object_id, revision, payload_hash, receipt)
    values(v_claim, v_org, 'manual', p_input#>>'{source,objectId}', p_input#>>'{source,revision}', v_hash, '{}'::jsonb);
  insert into public.purchase_evidence(id, organization_id, claim_id, document_id, document_type, invoice_id,
    business_date, source_occurred_at, transform_version, own_analytics, own_personalization, created_by)
    values(v_evidence, v_org, v_claim, p_input#>>'{evidence,documentId}', p_input#>>'{evidence,documentType}',
      (p_input#>>'{evidence,invoiceId}')::uuid, v_date, (p_input->>'occurredAt')::timestamptz,
      p_input#>>'{evidence,transformVersion}', (p_input#>>'{eligibility,ownAnalytics}')::boolean,
      (p_input#>>'{eligibility,ownPersonalization}')::boolean, v_user);

  for v_fact in select value from jsonb_array_elements(p_input->'facts') loop
    perform public.purchase_assert_object_v1(v_fact,
      array['lineId','measureKind','money','amountBasis','quantity','unit','inventoryItemId','itemName','vendorName','category',
        'originalEventId','merchandiseMinor','adjustments','allocations','unallocatedMinor','mapping'],
      array['lineId','measureKind','money','amountBasis','quantity','unit','inventoryItemId','itemName','vendorName','category',
        'originalEventId','merchandiseMinor','adjustments','allocations','unallocatedMinor','mapping']);
    foreach v_key in array array['lineId','measureKind','amountBasis','unit','inventoryItemId','itemName',
      'vendorName','category','originalEventId'] loop
      if jsonb_typeof(v_fact->v_key) not in ('string','null') or length(v_fact->>v_key) > 300 then
        raise exception using errcode = '22023', message = 'Invalid financial fact text';
      end if;
    end loop;
    if coalesce(length(v_fact->>'lineId'),0) not between 1 and 150 or v_fact->>'lineId' = any(v_seen) then
      raise exception using errcode = '22023', message = 'Unique source line IDs required';
    end if;
    v_seen := array_append(v_seen, v_fact->>'lineId');
    perform public.purchase_assert_object_v1(v_fact->'money', array['amountMinor','currency','exponent'], array['amountMinor','currency','exponent']);
    if jsonb_typeof(v_fact#>'{money,amountMinor}') <> 'string'
      or coalesce(v_fact#>>'{money,amountMinor}','') !~ '^(0|-?[1-9][0-9]{0,37})$'
      or coalesce(v_fact#>>'{money,currency}','') !~ '^[A-Z]{3}$'
      or jsonb_typeof(v_fact#>'{money,exponent}') <> 'number'
      or coalesce(v_fact#>>'{money,exponent}','') !~ '^(0|[1-9]|1[0-8])$' then
      raise exception using errcode = '22023', message = 'Exact amount and currency metadata required';
    end if;
    v_amount := (v_fact#>>'{money,amountMinor}')::numeric;
    if exists(select 1 from public.spend_events where organization_id = v_org
      and verification_state = 'verified' and currency = v_fact#>>'{money,currency}'
      and currency_exponent <> (v_fact#>>'{money,exponent}')::integer) then
      raise exception using errcode = '22023', message = 'Conflicting currency precision';
    end if;
    if v_fact->>'quantity' is not null and (jsonb_typeof(v_fact->'quantity') <> 'string'
      or v_fact->>'quantity' !~ '^(0|[1-9][0-9]*)(\.[0-9]{0,17}[1-9])?$'
      or length(replace(v_fact->>'quantity','.','')) > 38 or coalesce(length(v_fact->>'unit'),0) not between 1 and 100) then
      raise exception using errcode = '22023', message = 'Exact quantity and known unit required';
    end if;
    v_item := null;
    if v_fact->>'inventoryItemId' is not null then
      select * into v_item from public.inventory_items where id = (v_fact->>'inventoryItemId')::uuid and organization_id = v_org;
      if not found then raise exception using errcode = '42501', message = 'Product reference unavailable'; end if;
    end if;
    v_original := null;
    if v_fact->>'originalEventId' is not null then
      select * into v_original from public.spend_events where id = (v_fact->>'originalEventId')::uuid
        and organization_id = v_org and verification_state = 'verified';
      if not found then raise exception using errcode = '42501', message = 'Original purchase reference unavailable'; end if;
      if v_original.currency <> v_fact#>>'{money,currency}'
        or v_original.currency_exponent <> (v_fact#>>'{money,exponent}')::integer
        or v_original.amount_basis <> v_fact->>'amountBasis'
        or v_original.canonical_item_id is distinct from v_item.canonical_item_id
        or v_original.inventory_item_id is distinct from v_item.id
        or v_original.vendor_name is distinct from v_fact->>'vendorName'
        or v_original.category is distinct from v_fact->>'category'
        or v_original.buyer_user_id is distinct from (p_input->>'buyerUserId')::uuid
        or v_original.tracking_unit is distinct from v_fact->>'unit'
        or (v_fact->>'measureKind' = 'supplier_credit' and v_original.measure_kind <> 'verified_purchase')
        or (v_fact->>'measureKind' = 'cash_refund' and v_original.measure_kind <> 'cash_settlement')
        or (v_fact->>'measureKind' not in ('supplier_credit','cash_refund') and v_original.measure_kind <> v_fact->>'measureKind') then
        raise exception using errcode = '22023', message = 'Amendment must preserve original purchase dimensions';
      end if;
    elsif v_amount < 0 or v_fact->>'measureKind' in ('supplier_credit','cash_refund') or v_has_previous then
      raise exception using errcode = '22023', message = 'Credit or revision must link its original financial fact';
    end if;
    v_cash_error := case when v_fact->>'measureKind'='cash_refund' and exists (
      select 1 from public.spend_evidence_allocations where organization_id=v_org
        and spend_event_id=v_original.id and allocation_basis='financial_fact'
    ) then 'invalid: Refund exceeds allocated original payment' else 'Cash refunds exceed the original payment' end;
    -- The existing org/currency transaction lock serializes all callers, including
    -- raw P02, review and retained-file imports. Read the committed family after
    -- acquiring it; refunds need no financial allocation to be bounded.
    if v_original.id is not null and v_fact->>'measureKind' in ('cash_settlement','cash_refund') then
      if v_fact->>'measureKind'='cash_refund' then
        with recursive family as (
          select id,amount_minor from public.spend_events where id=v_original.id and organization_id=v_org
          union all select e.id,e.amount_minor from public.spend_events e join family f on e.original_event_id=f.id
            where e.organization_id=v_org and e.verification_state='verified'
        ) select sum(amount_minor) into v_cash_balance from family;
        if v_original.amount_minor<=0 or v_cash_balance+v_amount<0 then
          raise exception using errcode='22023',message=v_cash_error;
        end if;
      end if;
      with recursive ancestors as (
        select id,original_event_id from public.spend_events where id=v_original.id and organization_id=v_org
        union all select e.id,e.original_event_id from public.spend_events e join ancestors a on e.id=a.original_event_id
          where e.organization_id=v_org and e.verification_state='verified'
      ) select id into v_cash_root from ancestors where original_event_id is null;
      with recursive family as (
        select id,amount_minor,measure_kind from public.spend_events where id=v_cash_root and organization_id=v_org
        union all select e.id,e.amount_minor,e.measure_kind from public.spend_events e join family f on e.original_event_id=f.id
          where e.organization_id=v_org and e.verification_state='verified'
      ) select sum(amount_minor),bool_or(measure_kind='cash_refund') into v_cash_balance,v_cash_refunded from family;
      -- A later cash correction cannot invalidate previously bounded refunds.
      if (v_fact->>'measureKind'='cash_refund' or v_cash_refunded) and v_cash_balance+v_amount<0 then
        raise exception using errcode='22023',message=v_cash_error;
      end if;
    end if;
    if v_fact->>'measureKind' in ('supplier_credit','cash_refund') and v_amount > 0 then
      raise exception using errcode = '22023', message = 'Credits and refunds must be nonpositive';
    end if;
    if v_has_previous and not exists(select 1 from public.purchase_source_claims where id = v_original.claim_id
      and organization_id = v_org and economic_object_id = p_input#>>'{source,objectId}') then
      raise exception using errcode = '22023', message = 'Revision must amend the same economic object';
    end if;
    if jsonb_typeof(v_fact->'adjustments') <> 'array' or jsonb_array_length(v_fact->'adjustments') > 100 then
      raise exception using errcode = '22023', message = 'Invalid adjustments';
    end if;
    v_adjust_sum := 0;
    for v_adjust in select value from jsonb_array_elements(v_fact->'adjustments') loop
      perform public.purchase_assert_object_v1(v_adjust, array['kind','amountMinor'], array['kind','amountMinor']);
      if coalesce(v_adjust->>'kind','') not in ('line_discount','document_discount','tax','shipping','fee')
        or jsonb_typeof(v_adjust->'amountMinor') <> 'string'
        or coalesce(v_adjust->>'amountMinor','') !~ '^(0|-?[1-9][0-9]{0,37})$' then
        raise exception using errcode = '22023', message = 'Invalid exact adjustment';
      end if;
      v_adjust_sum := v_adjust_sum + (v_adjust->>'amountMinor')::numeric;
    end loop;
    if v_fact->>'merchandiseMinor' is not null and (jsonb_typeof(v_fact->'merchandiseMinor') <> 'string'
      or v_fact->>'merchandiseMinor' !~ '^(0|-?[1-9][0-9]{0,37})$'
      or v_fact->>'amountBasis' <> 'gross' or (v_fact->>'merchandiseMinor')::numeric + v_adjust_sum <> v_amount) then
      raise exception using errcode = '22023', message = 'Gross amount does not reconcile';
    end if;
    v_event := gen_random_uuid();
    insert into public.spend_events(id, organization_id, inventory_item_id, canonical_item_id, item_name, vendor_name,
      category, source, created_by, verification_state, measure_kind, amount_minor, currency, currency_exponent,
      amount_basis, business_date, source_occurred_at, buyer_user_id, original_event_id, evidence_version, exact_quantity,
      tracking_unit, claim_id, source_line_id, merchandise_minor, adjustments)
      values(v_event, v_org, v_item.id, v_item.canonical_item_id, v_fact->>'itemName', v_fact->>'vendorName',
        v_fact->>'category', 'purchase_evidence', v_user, 'verified', v_fact->>'measureKind', v_amount,
        v_fact#>>'{money,currency}', (v_fact#>>'{money,exponent}')::integer, v_fact->>'amountBasis', v_date,
        (p_input->>'occurredAt')::timestamptz, (p_input->>'buyerUserId')::uuid, v_original.id,
        p_input->>'version', v_fact->>'quantity', v_fact->>'unit', v_claim, v_fact->>'lineId',
        (v_fact->>'merchandiseMinor')::numeric, v_fact->'adjustments');
    if jsonb_typeof(v_fact->'allocations') <> 'array' or jsonb_array_length(v_fact->'allocations') > 1000
      or jsonb_typeof(v_fact->'unallocatedMinor') <> 'string'
      or coalesce(v_fact->>'unallocatedMinor','') !~ '^(0|-?[1-9][0-9]{0,37})$' then
      raise exception using errcode = '22023', message = 'Exact allocations required';
    end if;
    v_sum := (v_fact->>'unallocatedMinor')::numeric;
    v_quantity_sum := 0;
    if v_sum <> 0 then
      insert into public.spend_evidence_allocations(organization_id, spend_event_id, evidence_id, amount_minor, allocation_basis)
        values(v_org, v_event, v_evidence, v_sum, 'unallocated');
    end if;
    for v_alloc in select value from jsonb_array_elements(v_fact->'allocations') loop
      perform public.purchase_assert_object_v1(v_alloc,
        array['evidenceLineId','amountMinor','quantity','orderLineId','inventoryChangeId'],
        array['evidenceLineId','amountMinor','quantity','orderLineId','inventoryChangeId']);
      if jsonb_typeof(v_alloc->'amountMinor') <> 'string'
        or coalesce(v_alloc->>'amountMinor','') !~ '^(0|-?[1-9][0-9]{0,37})$'
        or coalesce(length(v_alloc->>'evidenceLineId'),0) not between 1 and 150
        or (v_alloc->>'quantity' is not null and (jsonb_typeof(v_alloc->'quantity') <> 'string'
          or v_alloc->>'quantity' !~ '^(0|[1-9][0-9]*)(\.[0-9]{0,17}[1-9])?$'
          or length(replace(v_alloc->>'quantity','.','')) > 38)) then
        raise exception using errcode = '22023', message = 'Invalid exact allocation';
      end if;
      if (v_alloc->>'amountMinor')::numeric * v_amount < 0
        or (v_amount = 0 and (v_alloc->>'amountMinor')::numeric <> 0) then
        raise exception using errcode = '22023', message = 'Allocation sign differs from financial fact';
      end if;
      if v_alloc->>'quantity' is not null then
        v_quantity_sum := v_quantity_sum + (v_alloc->>'quantity')::numeric;
        if v_fact->>'quantity' is null or v_quantity_sum > (v_fact->>'quantity')::numeric then
          raise exception using errcode = '22023', message = 'Allocation quantity exceeds known quantity';
        end if;
      end if;
      if v_alloc->>'orderLineId' is not null and not exists(select 1 from public.retailer_order_lines l
        join public.retailer_orders o on o.id = l.retailer_order_id
        where l.id = (v_alloc->>'orderLineId')::uuid and o.organization_id = v_org) then
        raise exception using errcode = '42501', message = 'Order reference unavailable';
      end if;
      if v_alloc->>'inventoryChangeId' is not null and not exists(select 1 from public.inventory_changes
        where id = (v_alloc->>'inventoryChangeId')::uuid and organization_id = v_org) then
        raise exception using errcode = '42501', message = 'Physical receipt reference unavailable';
      end if;
      v_sum := v_sum + (v_alloc->>'amountMinor')::numeric;
      insert into public.spend_evidence_allocations(organization_id, spend_event_id, evidence_id, evidence_line_id,
        order_line_id, inventory_change_id, amount_minor, exact_quantity, allocation_basis)
        values(v_org, v_event, v_evidence, v_alloc->>'evidenceLineId', (v_alloc->>'orderLineId')::uuid,
          (v_alloc->>'inventoryChangeId')::uuid, (v_alloc->>'amountMinor')::numeric, v_alloc->>'quantity', 'document_line');
    end loop;
    if v_sum <> v_amount or (v_fact->>'unallocatedMinor')::numeric * v_amount < 0
      or (v_amount = 0 and (v_fact->>'unallocatedMinor')::numeric <> 0) then
      raise exception using errcode = '22023', message = 'Allocations do not conserve the exact amount';
    end if;
    v_map := v_fact->'mapping';
    if v_map <> 'null'::jsonb then
      perform public.purchase_assert_object_v1(v_map,
        array['supplier','listingId','variant','listingUnit','trackingUnit','numerator','denominator'],
        array['supplier','listingId','variant','listingUnit','trackingUnit','numerator','denominator']);
      if v_item.canonical_item_id is null or coalesce(v_map->>'numerator','') !~ '^[1-9][0-9]{0,37}$'
        or coalesce(v_map->>'denominator','') !~ '^[1-9][0-9]{0,37}$'
        or coalesce(length(v_map->>'supplier'),0) not between 1 and 300
        or coalesce(length(v_map->>'listingId'),0) not between 1 and 300
        or coalesce(length(v_map->>'variant'),0) not between 1 and 300
        or coalesce(length(v_map->>'listingUnit'),0) not between 1 and 100
        or v_map->>'trackingUnit' is distinct from v_fact->>'unit' or v_fact->>'unit' is null
        or v_map->>'trackingUnit' is distinct from v_item.unit
        or jsonb_typeof(v_map->'numerator') <> 'string' or jsonb_typeof(v_map->'denominator') <> 'string' then
        raise exception using errcode = '22023', message = 'Verified exact listing and unit mapping required';
      end if;
      if exists(select 1 from public.verified_supplier_product_mappings where organization_id = v_org
        and supplier = v_map->>'supplier' and listing_id = v_map->>'listingId' and variant = v_map->>'variant' and version = v_claim
        and (canonical_item_id is distinct from v_item.canonical_item_id or listing_unit is distinct from v_map->>'listingUnit'
          or tracking_unit is distinct from v_map->>'trackingUnit' or conversion_numerator <> (v_map->>'numerator')::numeric
          or conversion_denominator <> (v_map->>'denominator')::numeric)) then
        raise exception using errcode = '22023', message = 'Conflicting listing mapping within one evidence revision';
      end if;
      insert into public.verified_supplier_product_mappings(organization_id, supplier, listing_id, variant, canonical_item_id,
        listing_unit, tracking_unit, conversion_numerator, conversion_denominator, evidence_id, version, verified_by)
        values(v_org, v_map->>'supplier', v_map->>'listingId', v_map->>'variant', v_item.canonical_item_id,
          v_map->>'listingUnit', v_map->>'trackingUnit', (v_map->>'numerator')::numeric,
          (v_map->>'denominator')::numeric, v_evidence, v_claim, v_user)
        on conflict (organization_id, supplier, listing_id, variant, version) do nothing;
    end if;
    v_events := v_events || jsonb_build_array(jsonb_build_object('lineId',v_fact->>'lineId','eventId',v_event));
  end loop;
  v_receipt := jsonb_build_object('version',1,'claimId',v_claim,'evidenceId',v_evidence,
    'projectionId',v_projection,'events',v_events);
  update public.purchase_source_claims set receipt = v_receipt where id = v_claim;
  insert into public.purchase_projection_outbox(id, organization_id, claim_id, receipt)
    values(v_projection, v_org, v_claim, v_receipt);
  return v_receipt;
end $$;
create or replace function public.purchase_financial_candidates_v1(p_identity jsonb,p_type text) returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('claimId',c.id,'identity',c.match_identity,
  'reason',case when nullif(lower(btrim(p_identity->>'reference')),'') is not null and lower(btrim(c.match_identity->>'reference'))=lower(btrim(p_identity->>'reference'))
   then 'supplier_reference' else 'supplier_date_amount' end) order by c.id),'[]')
 from public.purchase_source_claims c where c.organization_id=public.current_organization_id() and c.match_identity is not null
  and lower(regexp_replace(btrim(c.match_identity->>'supplier'),'\s+',' ','g'))=lower(regexp_replace(btrim(p_identity->>'supplier'),'\s+',' ','g'))
  and c.match_identity->>'currency'=p_identity->>'currency' and c.match_identity->>'exponent'=p_identity->>'exponent'
  and (((p_type in ('invoice','receipt','verified_purchase') or (p_type in ('other','order_commitment') and (p_identity->>'grossMinor')::numeric>0 and (c.match_identity->>'grossMinor')::numeric>0)) and nullif(lower(btrim(p_identity->>'reference')),'') is not null and lower(btrim(c.match_identity->>'reference'))=lower(btrim(p_identity->>'reference')))
    or (c.match_identity->>'businessDate'=p_identity->>'businessDate' and c.match_identity->>'grossMinor'=p_identity->>'grossMinor'))
  and exists(select 1 from public.spend_events e where e.claim_id=c.id and e.organization_id=c.organization_id
   and e.measure_kind=case p_type when 'other' then 'order_commitment' when 'order_commitment' then 'order_commitment' when 'cash_settlement' then 'cash_settlement' when 'cash_refund' then 'cash_refund' when 'supplier_credit' then 'supplier_credit' when 'credit_note' then 'supplier_credit' when 'payment_statement' then
    case when (p_identity->>'grossMinor')::numeric<0 then 'cash_refund' else 'cash_settlement' end else 'verified_purchase' end)
$$;

commit;

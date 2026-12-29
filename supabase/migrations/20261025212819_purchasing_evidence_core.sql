-- PM-653 / C01-C06 v1: financial evidence transaction, not source delivery intake.
begin;

create table public.purchase_source_claims (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null,
  source_connection_id uuid,
  economic_object_id text not null,
  revision text not null,
  payload_hash text not null,
  receipt jsonb not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique nulls not distinct (organization_id, provider, source_connection_id, economic_object_id, revision)
);

create table public.purchase_evidence (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  claim_id uuid not null,
  document_id text not null,
  document_type text not null check (document_type in ('invoice', 'receipt', 'credit_note', 'payment_statement', 'other')),
  invoice_id uuid references public.invoices(id),
  business_date date not null,
  source_occurred_at timestamptz,
  transform_version text not null,
  own_analytics boolean not null,
  own_personalization boolean not null,
  cross_org boolean not null default false check (not cross_org),
  model_training boolean not null default false check (not model_training),
  ingested_at timestamptz not null default now(),
  created_by uuid not null references public.users(id),
  unique (organization_id, id),
  foreign key (organization_id, claim_id) references public.purchase_source_claims(organization_id, id)
);
create index purchase_evidence_claim_idx on public.purchase_evidence(organization_id, claim_id);
create index purchase_evidence_invoice_idx on public.purchase_evidence(organization_id, invoice_id);

alter table public.spend_events
  add column verification_state text not null default 'legacy_unverified',
  add column measure_kind text,
  add column amount_minor numeric(38,0),
  add column currency text,
  add column currency_exponent integer,
  add column amount_basis text,
  add column business_date date,
  add column source_occurred_at timestamptz,
  add column buyer_user_id uuid references public.users(id),
  add column original_event_id uuid references public.spend_events(id),
  add column evidence_version text,
  add column exact_quantity text,
  add column tracking_unit text,
  add column claim_id uuid,
  add column source_line_id text,
  add column merchandise_minor numeric(38,0),
  add column adjustments jsonb,
  add constraint spend_events_org_id_unique unique (organization_id, id),
  add constraint spend_events_claim_fk foreign key (organization_id, claim_id)
    references public.purchase_source_claims(organization_id, id),
  add constraint spend_events_original_org_fk foreign key (organization_id, original_event_id)
    references public.spend_events(organization_id, id);
alter table public.spend_events drop constraint spend_events_source_check;
alter table public.spend_events add constraint spend_events_source_check
  check (source in ('rec_accepted', 'purchase_evidence'));
alter table public.spend_events add constraint spend_events_verified_shape check (
  (verification_state = 'legacy_unverified' and source = 'rec_accepted'
   and measure_kind is null and amount_minor is null and claim_id is null
   and currency is null and currency_exponent is null and amount_basis is null
   and business_date is null and original_event_id is null and evidence_version is null
   and exact_quantity is null and tracking_unit is null and source_line_id is null
   and merchandise_minor is null and adjustments is null and buyer_user_id is null
   and source_occurred_at is null)
  or
  (verification_state = 'verified' and source = 'purchase_evidence'
   and measure_kind in ('order_commitment', 'verified_purchase', 'supplier_credit', 'cash_settlement', 'cash_refund')
   and measure_kind is not null and amount_minor is not null
   and currency ~ '^[A-Z]{3}$' and currency is not null
   and currency_exponent between 0 and 18 and currency_exponent is not null
   and amount_basis in ('merchandise_net', 'gross', 'cash') and amount_basis is not null
   and business_date is not null and claim_id is not null and source_line_id is not null
   and evidence_version = 'restock-v2-binding-2026-10-25-draft.1' and evidence_version is not null
   and amount is null and quantity is null and unit_price is null
   and jsonb_typeof(adjustments) = 'array' and adjustments is not null
   and (exact_quantity is null or (tracking_unit is not null and exact_quantity ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'))
   and ((measure_kind in ('cash_settlement', 'cash_refund')) = (amount_basis = 'cash')))
);
create unique index spend_events_claim_line_idx on public.spend_events(organization_id, claim_id, source_line_id);
create index spend_events_business_date_idx on public.spend_events(organization_id, business_date, id);
create index spend_events_product_date_idx on public.spend_events(organization_id, canonical_item_id, business_date);
create index spend_events_original_idx on public.spend_events(organization_id, original_event_id);
create index spend_events_buyer_idx on public.spend_events(organization_id, buyer_user_id);

-- Preserve old recommendation writes; they cannot promote themselves into verified facts.
drop policy spend_events_insert on public.spend_events;
create policy spend_events_insert on public.spend_events for insert to authenticated
  with check (organization_id = public.current_organization_id() and verification_state = 'legacy_unverified');
revoke all on public.spend_events from anon;
revoke update, delete, truncate, references, trigger on public.spend_events from authenticated;
grant select, insert on public.spend_events to authenticated;

-- NUMERIC(38,0) must not cross PostgREST as a JSON number. Future scoped readers
-- consume this view's text amounts; security_invoker keeps the table's tenant RLS.
create view public.purchase_facts_v1 with (security_invoker = true) as
  select id, organization_id, inventory_item_id, canonical_item_id, item_name, vendor_name,
    category, measure_kind, amount_minor::text as amount_minor, currency, currency_exponent,
    amount_basis, business_date, source_occurred_at, buyer_user_id, original_event_id,
    evidence_version, exact_quantity, tracking_unit, claim_id, source_line_id,
    merchandise_minor::text as merchandise_minor, adjustments, created_at
  from public.spend_events where verification_state = 'verified';
revoke all on public.purchase_facts_v1 from public, anon, authenticated, service_role;
grant select on public.purchase_facts_v1 to authenticated;

create table public.spend_evidence_allocations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  spend_event_id uuid not null,
  evidence_id uuid not null,
  evidence_line_id text,
  order_line_id uuid references public.retailer_order_lines(id),
  inventory_change_id uuid references public.inventory_changes(id),
  amount_minor numeric(38,0) not null,
  exact_quantity text,
  allocation_basis text not null check (allocation_basis in ('document_line', 'unallocated')),
  foreign key (organization_id, spend_event_id) references public.spend_events(organization_id, id),
  foreign key (organization_id, evidence_id) references public.purchase_evidence(organization_id, id)
);
create index spend_allocations_event_idx on public.spend_evidence_allocations(organization_id, spend_event_id);
create index spend_allocations_evidence_idx on public.spend_evidence_allocations(organization_id, evidence_id);
create index spend_allocations_order_idx on public.spend_evidence_allocations(organization_id, order_line_id);
create index spend_allocations_stock_idx on public.spend_evidence_allocations(organization_id, inventory_change_id);

-- Organization-private supplier listing provenance, alongside the existing canonical catalog.
create table public.verified_supplier_product_mappings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  supplier text not null,
  listing_id text not null,
  variant text not null,
  canonical_item_id uuid not null references public.canonical_items(id),
  listing_unit text not null,
  tracking_unit text not null,
  conversion_numerator numeric(38,0) not null check (conversion_numerator > 0),
  conversion_denominator numeric(38,0) not null check (conversion_denominator > 0),
  evidence_id uuid not null,
  version uuid not null,
  verified_by uuid not null references public.users(id),
  verified_at timestamptz not null default now(),
  foreign key (organization_id, evidence_id) references public.purchase_evidence(organization_id, id),
  unique (organization_id, supplier, listing_id, variant, version)
);
create index supplier_mapping_product_idx on public.verified_supplier_product_mappings(organization_id, canonical_item_id);
create index supplier_mapping_evidence_idx on public.verified_supplier_product_mappings(organization_id, evidence_id);

create table public.purchase_projection_outbox (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  claim_id uuid not null,
  version integer not null default 1 check (version = 1),
  event_type text not null default 'purchase_evidence_posted' check (event_type = 'purchase_evidence_posted'),
  receipt jsonb not null,
  created_at timestamptz not null default now(),
  projected_at timestamptz,
  foreign key (organization_id, claim_id) references public.purchase_source_claims(organization_id, id),
  unique (organization_id, claim_id)
);
create index purchase_projection_pending_idx on public.purchase_projection_outbox(created_at, id) where projected_at is null;

do $$ declare t text; begin
  foreach t in array array['purchase_source_claims', 'purchase_evidence', 'spend_evidence_allocations',
    'verified_supplier_product_mappings', 'purchase_projection_outbox'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('create policy purchase_private_read on public.%I for select to authenticated using
      (organization_id = public.current_organization_id() and public.is_owner_or_manager()
       and public.role_has_capability(auth.uid(), ''invoice.confirm''))', t);
  end loop;
end $$;

-- Not callable by clients; the posting function also validates at the SQL boundary.
create function public.purchase_assert_object_v1(p_value jsonb, p_keys text[], p_required text[])
returns void language plpgsql immutable set search_path = '' as $$
begin
  if p_value is null or jsonb_typeof(p_value) <> 'object'
    or p_value - p_keys <> '{}'::jsonb or not (p_value ?& p_required) then
    raise exception using errcode = '22023', message = 'Invalid purchase evidence shape';
  end if;
end $$;
revoke all on function public.purchase_assert_object_v1(jsonb,text[],text[]) from public, anon, authenticated, service_role;

create function public.post_purchase_evidence_v1(p_input jsonb)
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
revoke all on function public.post_purchase_evidence_v1(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.post_purchase_evidence_v1(jsonb) to authenticated;
comment on function public.post_purchase_evidence_v1(jsonb) is
  'PM-653 C01-C06: authenticated financial posting only; no stock/payment initiation, source intake or projection dispatch.';
commit;

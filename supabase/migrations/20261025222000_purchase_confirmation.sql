-- PM-656 / C02: financial review extends existing invoices and the P02 ledger.
-- It never receives stock, pays a supplier, or processes provider deliveries.
begin;

create table public.invoice_purchase_reviews (
  invoice_id uuid primary key references public.invoices(id),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  state text not null check (state in ('held','rejected','confirmed','linked')),
  source_hash text check (source_hash ~ '^[a-f0-9]{64}$'),
  review_input jsonb not null,
  command_hash text not null,
  receipt jsonb not null,
  reviewed_by uuid not null references public.users(id),
  reviewed_at timestamptz not null default now()
);
create index invoice_purchase_source_idx on public.invoice_purchase_reviews(organization_id, source_hash)
  where source_hash is not null;
alter table public.invoice_purchase_reviews enable row level security;
revoke all on public.invoice_purchase_reviews from public, anon, authenticated, service_role;
grant select on public.invoice_purchase_reviews to authenticated;
create policy invoice_purchase_private_read on public.invoice_purchase_reviews for select to authenticated
  using (organization_id = public.current_organization_id() and public.is_owner_or_manager()
    and public.role_has_capability(auth.uid(), 'invoice.confirm'));

alter table public.purchase_source_claims add column match_identity jsonb;
alter table public.spend_evidence_allocations
  add column related_event_id uuid,
  add constraint spend_allocations_related_org_fk foreign key (organization_id, related_event_id)
    references public.spend_events(organization_id, id);
alter table public.spend_evidence_allocations drop constraint spend_evidence_allocations_allocation_basis_check;
alter table public.spend_evidence_allocations add constraint spend_evidence_allocations_allocation_basis_check
  check (allocation_basis in ('document_line','unallocated','financial_fact'));
alter table public.spend_evidence_allocations add constraint spend_allocations_related_shape check (
  (allocation_basis = 'financial_fact' and related_event_id is not null and exact_quantity is null
    and order_line_id is null and inventory_change_id is null)
  or (allocation_basis <> 'financial_fact' and related_event_id is null));
create index spend_allocations_related_idx on public.spend_evidence_allocations(organization_id, related_event_id);
create view public.purchase_fact_allocations_v1 with (security_invoker = true) as
  select id, organization_id, spend_event_id, related_event_id, evidence_id, amount_minor::text as amount_minor
  from public.spend_evidence_allocations where allocation_basis = 'financial_fact';
revoke all on public.purchase_fact_allocations_v1 from public, anon, authenticated, service_role;
grant select on public.purchase_fact_allocations_v1 to authenticated;

create function public.purchase_match_candidates_v1(p_identity jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('claimId', id, 'identity', match_identity,
    'reason', case when nullif(lower(btrim(p_identity->>'reference')), '') is not null
      and lower(btrim(match_identity->>'reference')) = lower(btrim(p_identity->>'reference'))
      then 'supplier_reference' else 'supplier_date_amount' end) order by id), '[]'::jsonb)
  from public.purchase_source_claims where organization_id = public.current_organization_id()
    and match_identity is not null
    and lower(regexp_replace(btrim(match_identity->>'supplier'), '\s+', ' ', 'g')) =
      lower(regexp_replace(btrim(p_identity->>'supplier'), '\s+', ' ', 'g'))
    and match_identity->>'currency' = p_identity->>'currency'
    and match_identity->>'exponent' = p_identity->>'exponent'
    and ((nullif(lower(btrim(p_identity->>'reference')), '') is not null
      and lower(btrim(match_identity->>'reference')) = lower(btrim(p_identity->>'reference')))
      or (match_identity->>'businessDate' = p_identity->>'businessDate'
        and match_identity->>'grossMinor' = p_identity->>'grossMinor'))
$$;
revoke all on function public.purchase_match_candidates_v1(jsonb) from public, anon, authenticated, service_role;

-- Private helper: caller holds the org financial-review lock. All relationships
-- refer to already posted facts; repeated evidence is never another financial fact.
create function public.purchase_allocate_fact_v1(p_source uuid, p_target uuid, p_evidence uuid, p_amount text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  s public.spend_events%rowtype; t public.spend_events%rowtype;
  v_amount numeric; v_used numeric; v_limit numeric; v_id uuid := gen_random_uuid();
begin
  if p_amount is null or p_amount !~ '^-?[1-9][0-9]{0,37}$' then
    raise exception using errcode='22023', message='invalid: A nonzero exact allocation is required';
  end if;
  v_amount := p_amount::numeric;
  select * into s from public.spend_events where id=p_source and organization_id=v_org and verification_state='verified';
  select * into t from public.spend_events where id=p_target and organization_id=v_org and verification_state='verified';
  if s.id is null or t.id is null then
    raise exception using errcode='42501', message='forbidden: Financial reference unavailable';
  end if;
  if s.currency <> t.currency or s.currency_exponent <> t.currency_exponent
    or t.original_event_id is not null
    or not ((s.measure_kind='verified_purchase' and t.measure_kind='order_commitment' and s.amount_basis=t.amount_basis)
      or (s.measure_kind in ('cash_settlement','cash_refund') and t.measure_kind='verified_purchase' and t.amount_basis='gross'))
    or v_amount*s.amount_minor <= 0 then
    raise exception using errcode='22023', message='invalid: Incompatible financial allocation';
  end if;
  select coalesce(sum(amount_minor),0) into v_used from public.spend_evidence_allocations
    where organization_id=v_org and spend_event_id=s.id and allocation_basis='financial_fact';
  if abs(v_used+v_amount)>abs(s.amount_minor) then
    raise exception using errcode='22023', message='invalid: Allocation exceeds source amount';
  end if;
  if v_amount<0 then
    select coalesce(sum(a.amount_minor),0) into v_limit from public.spend_evidence_allocations a
      join public.spend_events f on f.id=a.spend_event_id and f.organization_id=a.organization_id
      where a.organization_id=v_org and a.related_event_id=t.id and a.allocation_basis='financial_fact'
        and (f.id=s.original_event_id or (f.amount_minor<0 and f.original_event_id=s.original_event_id));
    if v_limit+v_amount<0 then
      raise exception using errcode='22023', message=case when s.measure_kind in ('cash_settlement','cash_refund')
        then 'invalid: Refund exceeds allocated original payment' else 'invalid: Reversal exceeds original purchase allocation' end;
    end if;
  end if;
  if t.measure_kind='order_commitment' then
    with recursive family as (
      select id, amount_minor from public.spend_events where id=t.id and organization_id=v_org
      union all select e.id,e.amount_minor from public.spend_events e join family f on e.original_event_id=f.id
        where e.organization_id=v_org and e.measure_kind='order_commitment'
    ) select sum(amount_minor) into v_limit from family;
  else v_limit := t.amount_minor;
  end if;
  select coalesce(sum(amount_minor),0) into v_used from public.spend_evidence_allocations
    where organization_id=v_org and related_event_id=t.id and allocation_basis='financial_fact';
  if v_used+v_amount<0 or v_used+v_amount>v_limit then
    raise exception using errcode='22023', message='invalid: Allocation exceeds remaining target amount';
  end if;
  insert into public.spend_evidence_allocations(id, organization_id, spend_event_id, related_event_id,
    evidence_id, amount_minor, allocation_basis) values(v_id,v_org,s.id,t.id,p_evidence,v_amount,'financial_fact');
  return v_id;
end $$;
revoke all on function public.purchase_allocate_fact_v1(uuid,uuid,uuid,text) from public, anon, authenticated, service_role;

create function public.confirm_purchase_invoice_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id(); v_user uuid := auth.uid();
  c jsonb; ident jsonb; posting jsonb; a jsonb; f jsonb;
  inv public.invoices%rowtype; prior public.invoice_purchase_reviews%rowtype; duplicate public.invoice_purchase_reviews%rowtype;
  target public.spend_events%rowtype; claim public.purchase_source_claims%rowtype;
  v_action text; v_state text; v_hash text; v_source_hash text; v_type text;
  v_candidates jsonb := '[]'::jsonb; v_result jsonb; v_posted jsonb; v_allocations jsonb := '[]'::jsonb;
  v_evidence uuid; v_source uuid; v_allocation uuid; v_total numeric := 0; v_amount numeric; v_quantity numeric;
  v_seen text[] := '{}';
begin
  if v_user is null or v_org is null or auth.role()<>'authenticated' or public.is_owner_or_manager() is not true
    or public.role_has_capability(v_user,'invoice.confirm') is not true then
    raise exception using errcode='42501', message='forbidden: Purchase confirmation permission required';
  end if;
  perform public.purchase_assert_object_v1(p_input,array['command','sourceHash','expectedFilePath'],array['command','sourceHash','expectedFilePath']);
  c := p_input->'command'; v_action := c->>'action'; v_source_hash := p_input->>'sourceHash';
  if octet_length(p_input::text)>1048576 or c->>'version' is distinct from 'purchase-confirmation-v1'
    or v_action is null or v_action not in ('post','link','preview','hold','reject')
    or jsonb_typeof(p_input->'sourceHash') not in ('string','null')
    or jsonb_typeof(p_input->'expectedFilePath') not in ('string','null')
    or (v_source_hash is not null and v_source_hash !~ '^[a-f0-9]{64}$') then
    raise exception using errcode='22023', message='invalid: Unsupported purchase confirmation';
  end if;
  if v_action='post' then
    perform public.purchase_assert_object_v1(c,array['version','invoiceId','action','identity','purchase','distinctPurchase','links'],
      array['version','invoiceId','action','identity','purchase','distinctPurchase','links']);
  elsif v_action='link' then
    perform public.purchase_assert_object_v1(c,array['version','invoiceId','action','identity','claimId','documentType','lines'],
      array['version','invoiceId','action','identity','claimId','documentType','lines']);
  elsif v_action='preview' then
    perform public.purchase_assert_object_v1(c,array['version','invoiceId','action','identity'],array['version','invoiceId','action','identity']);
  else
    perform public.purchase_assert_object_v1(c,array['version','invoiceId','action'],array['version','invoiceId','action']);
  end if;
  -- One org lock is sufficient for the small human-review transaction; P02's own
  -- currency/source locks still protect its independent callers. Never hold stock locks.
  perform pg_advisory_xact_lock(hashtextextended(v_org::text || ':purchase-review',0));
  select * into inv from public.invoices where id=(c->>'invoiceId')::uuid and organization_id=v_org for update;
  if not found then raise exception using errcode='42501', message='forbidden: Invoice unavailable'; end if;
  if inv.file_url is distinct from p_input->>'expectedFilePath' then
    raise exception using errcode='23505', message='conflict: The invoice file changed; reload before confirming';
  end if;
  if v_action in ('post','link') and inv.file_url is not null and v_source_hash is null then
    raise exception using errcode='22023', message='invalid: Read the original invoice file before confirming';
  end if;
  v_hash := encode(extensions.digest(p_input::text,'sha256'),'hex');
  select * into prior from public.invoice_purchase_reviews where invoice_id=inv.id and organization_id=v_org;
  if found and prior.state in ('confirmed','linked','rejected') then
    if prior.command_hash=v_hash then return prior.receipt; end if;
    if v_action='preview' then return prior.receipt; end if;
    raise exception using errcode='23505', message='conflict: This invoice already has a financial review decision';
  end if;
  if inv.review_status='rejected' and v_action not in ('hold','reject','preview') then
    raise exception using errcode='23505', message='conflict: A rejected invoice cannot post a purchase';
  end if;
  if v_action in ('post','link','preview') then
    ident := c->'identity';
    perform public.purchase_assert_object_v1(ident,array['supplier','reference','businessDate','currency','exponent','grossMinor'],
      array['supplier','reference','businessDate','currency','exponent','grossMinor']);
    if jsonb_typeof(ident->'supplier')<>'string' or coalesce(length(btrim(ident->>'supplier')),0) not between 1 and 300
      or jsonb_typeof(ident->'reference') not in ('string','null') or length(ident->>'reference')>300
      or coalesce(ident->>'businessDate','') !~ '^\d{4}-\d{2}-\d{2}$'
      or coalesce(ident->>'currency','') !~ '^[A-Z]{3}$' or jsonb_typeof(ident->'exponent')<>'number'
      or coalesce(ident->>'exponent','') !~ '^(0|[1-9]|1[0-8])$'
      or jsonb_typeof(ident->'grossMinor')<>'string' or coalesce(ident->>'grossMinor','') !~ '^(0|-?[1-9][0-9]{0,37})$' then
      raise exception using errcode='22023', message='invalid: Exact supplier, date and currency amounts are required';
    end if;
    perform (ident->>'businessDate')::date;
    v_candidates := public.purchase_match_candidates_v1(ident);
  end if;
  if v_action='preview' then
    return jsonb_build_object('version',1,'invoiceId',inv.id,'state','needs_review','candidates',v_candidates);
  end if;
  if v_action in ('post','link') and v_source_hash is not null then
    select * into duplicate from public.invoice_purchase_reviews where organization_id=v_org
      and source_hash=v_source_hash and state in ('confirmed','linked') order by reviewed_at,invoice_id limit 1;
    if found then
      if duplicate.review_input#>'{command,identity}' is distinct from ident then
        raise exception using errcode='23505', message='conflict: This file was already confirmed with different details';
      end if;
      v_state := 'linked';
      v_result := duplicate.receipt || jsonb_build_object('invoiceId',inv.id,'state','linked','duplicateOf',duplicate.invoice_id);
    end if;
  end if;
  if v_result is null and v_action='post' then
    posting := c->'purchase';
    if posting#>>'{evidence,invoiceId}' is distinct from inv.id::text
      or posting#>>'{source,objectId}' is distinct from ('invoice:'||inv.id::text)
      or posting#>>'{source,revision}' is distinct from '1'
      or posting->>'businessDate' is distinct from ident->>'businessDate'
      or jsonb_typeof(c->'distinctPurchase')<>'boolean' or jsonb_typeof(c->'links')<>'array'
      or jsonb_array_length(c->'links')>1000 or jsonb_typeof(posting->'facts')<>'array'
      or jsonb_array_length(posting->'facts') not between 1 and 1000 then
      raise exception using errcode='22023', message='invalid: Financial evidence must identify this invoice and original date';
    end if;
    v_type := posting#>>'{evidence,documentType}';
    for f in select value from jsonb_array_elements(posting->'facts') loop
      if f#>>'{money,currency}' is distinct from ident->>'currency'
        or f#>>'{money,exponent}' is distinct from ident->>'exponent'
        or lower(btrim(f->>'vendorName')) is distinct from lower(btrim(ident->>'supplier'))
        or jsonb_typeof(f#>'{money,amountMinor}')<>'string'
        or coalesce(f#>>'{money,amountMinor}','') !~ '^(0|-?[1-9][0-9]{0,37})$'
        or not coalesce((v_type in ('invoice','receipt') and f->>'measureKind'='verified_purchase' and f->>'amountBasis'='gross')
          or (v_type='credit_note' and f->>'measureKind'='supplier_credit' and f->>'amountBasis'='gross')
          or (v_type='payment_statement' and f->>'measureKind' in ('cash_settlement','cash_refund'))
          or (v_type='other' and f->>'measureKind'='order_commitment'),false) then
        raise exception using errcode='22023', message='invalid: Document, purchase and payment measures must stay separate';
      end if;
      v_total := v_total+(f#>>'{money,amountMinor}')::numeric;
    end loop;
    if v_total<>(ident->>'grossMinor')::numeric then
      raise exception using errcode='22023', message='invalid: Financial lines must reconcile to the original document amount';
    end if;
    if v_type in ('invoice','receipt') and jsonb_array_length(v_candidates)>0 and not (c->>'distinctPurchase')::boolean then
      v_state := 'held';
      v_result := jsonb_build_object('version',1,'invoiceId',inv.id,'state','needs_review','candidates',v_candidates);
    else
      v_posted := public.post_purchase_evidence_v1(posting);
      v_evidence := (v_posted->>'evidenceId')::uuid;
      if v_type in ('invoice','receipt') then
        update public.purchase_source_claims set match_identity=ident where id=(v_posted->>'claimId')::uuid and organization_id=v_org;
      end if;
      for a in select value from jsonb_array_elements(c->'links') loop
        perform public.purchase_assert_object_v1(a,array['sourceLineId','targetEventId','amountMinor'],array['sourceLineId','targetEventId','amountMinor']);
        select (value->>'eventId')::uuid into v_source from jsonb_array_elements(v_posted->'events') where value->>'lineId'=a->>'sourceLineId';
        if v_source is null then raise exception using errcode='22023', message='invalid: Source financial line unavailable'; end if;
        v_allocation := public.purchase_allocate_fact_v1(v_source,(a->>'targetEventId')::uuid,v_evidence,a->>'amountMinor');
        v_allocations := v_allocations || to_jsonb(v_allocation);
      end loop;
      v_state := 'confirmed';
      v_result := jsonb_build_object('version',1,'invoiceId',inv.id,'state',v_state,'purchase',v_posted,'allocationIds',v_allocations);
    end if;
  elsif v_result is null and v_action='link' then
    select * into claim from public.purchase_source_claims where id=(c->>'claimId')::uuid and organization_id=v_org;
    if not found or claim.match_identity is null then raise exception using errcode='42501', message='forbidden: Purchase match unavailable'; end if;
    if lower(regexp_replace(btrim(claim.match_identity->>'supplier'),'\s+',' ','g'))<>
        lower(regexp_replace(btrim(ident->>'supplier'),'\s+',' ','g'))
      or claim.match_identity->>'currency'<>ident->>'currency' or claim.match_identity->>'exponent'<>ident->>'exponent'
      or coalesce(c->>'documentType','') not in ('invoice','receipt')
      or jsonb_typeof(c->'lines')<>'array' or jsonb_array_length(c->'lines') not between 1 and 1000 then
      raise exception using errcode='22023', message='invalid: Explicit matching purchase lines are required';
    end if;
    v_evidence := gen_random_uuid();
    insert into public.purchase_evidence(id,organization_id,claim_id,document_id,document_type,invoice_id,business_date,
      transform_version,own_analytics,own_personalization,created_by)
      values(v_evidence,v_org,claim.id,coalesce('sha256:'||v_source_hash,'invoice:'||inv.id::text),c->>'documentType',inv.id,
        (ident->>'businessDate')::date,'purchase-confirmation-v1',false,false,v_user);
    for a in select value from jsonb_array_elements(c->'lines') loop
      perform public.purchase_assert_object_v1(a,array['eventId','lineId','amountMinor','quantity','inventoryChangeId','orderLineId'],
        array['eventId','lineId','amountMinor','quantity','inventoryChangeId','orderLineId']);
      select * into target from public.spend_events where id=(a->>'eventId')::uuid and organization_id=v_org
        and claim_id=claim.id and measure_kind='verified_purchase';
      if not found then raise exception using errcode='42501', message='forbidden: Matching purchase line unavailable'; end if;
      if jsonb_typeof(a->'amountMinor')<>'string' or coalesce(a->>'amountMinor','') !~ '^(0|[1-9][0-9]{0,37})$'
        or coalesce(length(a->>'lineId'),0) not between 1 and 150 or a->>'lineId'=any(v_seen)
        or (a->>'quantity' is not null and (jsonb_typeof(a->'quantity')<>'string'
          or a->>'quantity' !~ '^(0|[1-9][0-9]*)(\.[0-9]{0,17}[1-9])?$' or length(replace(a->>'quantity','.',''))>38)) then
        raise exception using errcode='22023', message='invalid: Exact distinct document allocations are required';
      end if;
      v_seen := array_append(v_seen,a->>'lineId');
      v_amount := (a->>'amountMinor')::numeric; v_total := v_total+v_amount;
      select coalesce(sum(amount_minor),0),coalesce(sum(exact_quantity::numeric),0) into v_amount,v_quantity
        from public.spend_evidence_allocations where evidence_id=v_evidence and spend_event_id=target.id;
      if v_amount+(a->>'amountMinor')::numeric>target.amount_minor
        or (a->>'quantity' is not null and (target.exact_quantity is null
          or v_quantity+(a->>'quantity')::numeric>target.exact_quantity::numeric)) then
        raise exception using errcode='22023', message='invalid: Document allocation exceeds the purchase line';
      end if;
      if a->>'inventoryChangeId' is not null and not exists(select 1 from public.inventory_changes m
        where m.id=(a->>'inventoryChangeId')::uuid and m.organization_id=v_org and m.inventory_item_id=target.inventory_item_id
          and m.source='vendor_delivery' and m.quantity_delta>0 and m.transfer_id is null and m.undo_of_change_id is null
          and not exists(select 1 from public.inventory_changes reversal where reversal.organization_id=v_org and reversal.undo_of_change_id=m.id)
          and a->>'quantity' is not null and (a->>'quantity')::numeric+coalesce((
            select sum(allocated.exact_quantity::numeric) from public.spend_evidence_allocations allocated
              where allocated.evidence_id=v_evidence and allocated.inventory_change_id=m.id),0)<=m.quantity_delta) then
        raise exception using errcode='42501', message='forbidden: Physical receipt reference unavailable';
      end if;
      if a->>'orderLineId' is not null and not exists(select 1 from public.retailer_order_lines l
        join public.retailer_orders o on o.id=l.retailer_order_id where l.id=(a->>'orderLineId')::uuid and o.organization_id=v_org) then
        raise exception using errcode='42501', message='forbidden: Order line reference unavailable';
      end if;
      insert into public.spend_evidence_allocations(organization_id,spend_event_id,evidence_id,evidence_line_id,
        amount_minor,exact_quantity,inventory_change_id,order_line_id,allocation_basis)
        values(v_org,target.id,v_evidence,a->>'lineId',(a->>'amountMinor')::numeric,a->>'quantity',
          (a->>'inventoryChangeId')::uuid,(a->>'orderLineId')::uuid,'document_line');
    end loop;
    if v_total<>(ident->>'grossMinor')::numeric then
      raise exception using errcode='22023', message='invalid: Document allocations must conserve its exact amount';
    end if;
    v_state := 'linked';
    v_result := jsonb_build_object('version',1,'invoiceId',inv.id,'state',v_state,'claimId',claim.id,'evidenceId',v_evidence);
  elsif v_result is null then
    v_state := case when v_action='reject' then 'rejected' else 'held' end;
    v_result := jsonb_build_object('version',1,'invoiceId',inv.id,'state',v_state);
  end if;
  insert into public.invoice_purchase_reviews(invoice_id,organization_id,state,source_hash,review_input,command_hash,receipt,reviewed_by)
    values(inv.id,v_org,v_state,v_source_hash,p_input,v_hash,v_result,v_user)
    on conflict(invoice_id) do update set state=excluded.state,source_hash=excluded.source_hash,review_input=excluded.review_input,
      command_hash=excluded.command_hash,receipt=excluded.receipt,reviewed_by=excluded.reviewed_by,reviewed_at=now();
  return v_result;
end $$;
revoke all on function public.confirm_purchase_invoice_v1(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.confirm_purchase_invoice_v1(jsonb) to authenticated;

-- STABLE uses one calling-query snapshot for the complete connected component.
-- This avoids combining a pre-payment page with a post-credit page over HTTP.
create function public.load_purchase_reconciliation_v1(p_claim uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id(); v_ids uuid[]; v_facts jsonb; v_links jsonb;
begin
  if auth.uid() is null or v_org is null or auth.role()<>'authenticated' or public.is_owner_or_manager() is not true
    or public.role_has_capability(auth.uid(),'invoice.confirm') is not true then
    raise exception using errcode='42501', message='forbidden: Purchase reconciliation permission required';
  end if;
  with recursive edges as (
    select spend_event_id a,related_event_id b from public.spend_evidence_allocations
      where organization_id=v_org and allocation_basis='financial_fact'
    union all select id,original_event_id from public.spend_events
      where organization_id=v_org and verification_state='verified' and original_event_id is not null
  ), connected(id) as (
    select id from public.spend_events where organization_id=v_org and claim_id=p_claim and verification_state='verified'
    union select case when e.a=n.id then e.b else e.a end from connected n join edges e on e.a=n.id or e.b=n.id
  ) select array_agg(id) into v_ids from (select id from connected limit 1001) bounded;
  if v_ids is null then return null; end if;
  if cardinality(v_ids)>1000 then raise exception using errcode='54000', message='Purchase reconciliation exceeds its bounded scope'; end if;
  select jsonb_agg(jsonb_build_object('id',id,'measureKind',measure_kind,'amountMinor',amount_minor::text,
    'currency',currency,'exponent',currency_exponent,'originalEventId',original_event_id,'amountBasis',amount_basis) order by id)
    into v_facts from public.spend_events where organization_id=v_org and id=any(v_ids);
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'sourceEventId',spend_event_id,'targetEventId',related_event_id,
    'amountMinor',amount_minor::text) order by id),'[]'::jsonb) into v_links from (
      select id,spend_event_id,related_event_id,amount_minor from public.spend_evidence_allocations
        where organization_id=v_org and allocation_basis='financial_fact' and spend_event_id=any(v_ids) limit 1001
    ) bounded;
  if jsonb_array_length(v_links)>1000 then raise exception using errcode='54000', message='Purchase reconciliation exceeds its bounded scope'; end if;
  return jsonb_build_object('facts',v_facts,'allocations',v_links);
end $$;
revoke all on function public.load_purchase_reconciliation_v1(uuid) from public, anon, authenticated, service_role;
grant execute on function public.load_purchase_reconciliation_v1(uuid) to authenticated;
commit;

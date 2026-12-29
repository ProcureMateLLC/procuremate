-- PM-680: classified native source evidence uses the existing review and P05 transaction.
-- Purpose is private web metadata, never consent, payment evidence, stock or dispatch authority.
begin;
alter table public.invoice_capture_reviews add column purpose text not null default 'financial_document'
 check (purpose in ('financial_document','order_confirmation','shipment','cancellation'));

create or replace function public.invoice_capture_json_v1(r public.invoice_capture_reviews) returns jsonb
language sql stable set search_path='' as $$
 select jsonb_build_object('id',r.id,'revision',r.revision,'state',r.state,'sourcePath',r.source_path,'sourceHash',r.source_hash,
 'original',r.original_document,'document',r.document,'choices',r.choices,'checkedSource',r.checked_source,
 'paymentEvidenceChecked',r.payment_evidence_checked,'purpose',r.purpose,
 'sourceKind',(select p.evidence_kind from public.source_document_parts p where p.review_id=r.id and p.organization_id=r.organization_id order by p.id limit 1),
 'result',r.result,'updatedAt',r.updated_at)
$$;

-- Derive search metadata only from the already confirmed P05 order's retained identity.
-- No monetary facts or evidence are invented or rewritten.
update public.purchase_source_claims c set match_identity=r.review_input#>'{command,identity}'
 from public.invoice_purchase_reviews r
 where c.organization_id=r.organization_id and c.id=(r.receipt#>>'{purchase,claimId}')::uuid
  and c.match_identity is null and r.state='confirmed'
  and r.review_input#>>'{command,purchase,evidence,documentType}'='other'
  and exists(select 1 from public.spend_events e where e.claim_id=c.id and e.organization_id=c.organization_id and e.measure_kind='order_commitment');

create or replace function public.purchase_financial_candidates_v1(p_identity jsonb,p_type text) returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('claimId',c.id,'identity',c.match_identity,
  'reason',case when nullif(lower(btrim(p_identity->>'reference')),'') is not null and lower(btrim(c.match_identity->>'reference'))=lower(btrim(p_identity->>'reference'))
   then 'supplier_reference' else 'supplier_date_amount' end) order by c.id),'[]')
 from public.purchase_source_claims c where c.organization_id=public.current_organization_id() and c.match_identity is not null
  and lower(regexp_replace(btrim(c.match_identity->>'supplier'),'\s+',' ','g'))=lower(regexp_replace(btrim(p_identity->>'supplier'),'\s+',' ','g'))
  and c.match_identity->>'currency'=p_identity->>'currency' and c.match_identity->>'exponent'=p_identity->>'exponent'
  and ((p_type in ('invoice','receipt','verified_purchase','other','order_commitment') and nullif(lower(btrim(p_identity->>'reference')),'') is not null and lower(btrim(c.match_identity->>'reference'))=lower(btrim(p_identity->>'reference')))
    or (c.match_identity->>'businessDate'=p_identity->>'businessDate' and c.match_identity->>'grossMinor'=p_identity->>'grossMinor'))
  and exists(select 1 from public.spend_events e where e.claim_id=c.id and e.organization_id=c.organization_id
   and e.measure_kind=case p_type when 'other' then 'order_commitment' when 'order_commitment' then 'order_commitment' when 'cash_settlement' then 'cash_settlement' when 'cash_refund' then 'cash_refund' when 'supplier_credit' then 'supplier_credit' when 'credit_note' then 'supplier_credit' when 'payment_statement' then
    case when (p_identity->>'grossMinor')::numeric<0 then 'cash_refund' else 'cash_settlement' end else 'verified_purchase' end)
$$;

create or replace function public.confirm_purchase_invoice_v1(p_input jsonb) returns jsonb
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
    v_type:=case when v_action='post' then c#>>'{purchase,evidence,documentType}' when v_action='link' then c->>'documentType' else 'invoice' end;
    v_candidates := public.purchase_financial_candidates_v1(ident,case when v_action='post' then c#>>'{purchase,facts,0,measureKind}' else v_type end);
  end if;
  if v_action='preview' then
    return jsonb_build_object('version',1,'invoiceId',inv.id,'state','needs_review','candidates',v_candidates);
  end if;
  if v_action in ('post','link') and v_source_hash is not null then
    select * into duplicate from public.invoice_purchase_reviews where organization_id=v_org
      and source_hash=v_source_hash and state in ('confirmed','linked') order by reviewed_at,invoice_id limit 1;
    if found then
      if duplicate.review_input#>'{command,identity}' is distinct from ident
        or coalesce(duplicate.review_input#>>'{command,purchase,evidence,documentType}',duplicate.review_input#>>'{command,documentType}') not in
         (v_type,case when v_type='invoice' then 'receipt' when v_type='receipt' then 'invoice' else v_type end) then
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
    if v_type in ('invoice','receipt','credit_note','payment_statement','other') and jsonb_array_length(v_candidates)>0 and not (c->>'distinctPurchase')::boolean then
      v_state := 'held';
      v_result := jsonb_build_object('version',1,'invoiceId',inv.id,'state','needs_review','candidates',v_candidates);
    else
      v_posted := public.post_purchase_evidence_v1(posting);
      v_evidence := (v_posted->>'evidenceId')::uuid;
      if v_type in ('invoice','receipt','credit_note','payment_statement','other') then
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
      or coalesce(c->>'documentType','') not in ('invoice','receipt','credit_note','payment_statement','other')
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
        and claim_id=claim.id and measure_kind=case c->>'documentType' when 'other' then 'order_commitment' when 'credit_note' then 'supplier_credit'
          when 'payment_statement' then case when (ident->>'grossMinor')::numeric<0 then 'cash_refund' else 'cash_settlement' end else 'verified_purchase' end;
      if not found then raise exception using errcode='42501', message='forbidden: Matching purchase line unavailable'; end if;
      if jsonb_typeof(a->'amountMinor')<>'string' or coalesce(a->>'amountMinor','') !~ '^(0|-?[1-9][0-9]{0,37})$'
        or (a->>'amountMinor')::numeric*target.amount_minor<0
        or coalesce(length(a->>'lineId'),0) not between 1 and 150 or a->>'lineId'=any(v_seen)
        or (a->>'quantity' is not null and (jsonb_typeof(a->'quantity')<>'string'
          or a->>'quantity' !~ '^(0|[1-9][0-9]*)(\.[0-9]{0,17}[1-9])?$' or length(replace(a->>'quantity','.',''))>38)) then
        raise exception using errcode='22023', message='invalid: Exact distinct document allocations are required';
      end if;
      v_seen := array_append(v_seen,a->>'lineId');
      v_amount := (a->>'amountMinor')::numeric; v_total := v_total+v_amount;
      select coalesce(sum(amount_minor),0),coalesce(sum(exact_quantity::numeric),0) into v_amount,v_quantity
        from public.spend_evidence_allocations where evidence_id=v_evidence and spend_event_id=target.id;
      if abs(v_amount+(a->>'amountMinor')::numeric)>abs(target.amount_minor)
        or (a->>'quantity' is not null and (target.exact_quantity is null
          or v_quantity+(a->>'quantity')::numeric>target.exact_quantity::numeric)) then
        raise exception using errcode='22023', message='invalid: Document allocation exceeds the purchase line';
      end if;
      if a->>'inventoryChangeId' is not null and (target.measure_kind<>'verified_purchase' or not exists(select 1 from public.inventory_changes m
        where m.id=(a->>'inventoryChangeId')::uuid and m.organization_id=v_org and m.inventory_item_id=target.inventory_item_id
          and m.source='vendor_delivery' and m.quantity_delta>0 and m.transfer_id is null and m.undo_of_change_id is null
          and not exists(select 1 from public.inventory_changes reversal where reversal.organization_id=v_org and reversal.undo_of_change_id=m.id)
          and a->>'quantity' is not null and (a->>'quantity')::numeric+coalesce((
            select sum(allocated.exact_quantity::numeric) from public.spend_evidence_allocations allocated
              where allocated.evidence_id=v_evidence and allocated.inventory_change_id=m.id),0)<=m.quantity_delta)) then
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

create or replace function public.write_invoice_capture_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 v_org uuid:=public.current_organization_id(); v_id uuid; v_request uuid; v_action text; v_hash text;
 r public.invoice_capture_reviews%rowtype; prior public.invoice_capture_write_receipts%rowtype;
 c jsonb; response jsonb; ident jsonb; v_claim uuid; v_type text; v_measure text; v_purpose text;
begin
 perform public.invoice_capture_assert_access_v1();
 perform public.purchase_assert_object_v1(p_input,array['id','requestId','revision','action','document','choices','checkedSource','sourcePath','sourceHash','confirmation','linkClaimId','paymentEvidenceChecked','purpose'],
   array['id','requestId','revision','action']);
 v_id:=(p_input->>'id')::uuid; v_request:=(p_input->>'requestId')::uuid; v_action:=p_input->>'action';
 if v_id is null or v_request is null or octet_length(p_input::text)>1048576 or v_action is null
  or v_action not in ('create','save','confirm','reject') or coalesce(p_input->>'revision','')!~'^(0|[1-9][0-9]{0,8})$' then
  raise exception using errcode='22023',message='invalid: Unsupported capture review';
 end if;
 -- Match P05 lock order so decisions on the existing invoice cannot race this draft.
 perform pg_advisory_xact_lock(hashtextextended(v_org::text||':purchase-review',0));
 perform pg_advisory_xact_lock(hashtextextended(v_id::text||':invoice-capture',0));
 select * into r from public.invoice_capture_reviews where id=v_id for update;
 if found and r.organization_id<>v_org then raise exception using errcode='42501',message='forbidden: Review unavailable'; end if;
 if p_input ? 'purpose' and (jsonb_typeof(p_input->'purpose') is distinct from 'string'
  or p_input->>'purpose' not in ('financial_document','order_confirmation','shipment','cancellation')) then
  raise exception 'invalid: Unsupported review purpose' using errcode='22023'; end if;
 v_purpose:=coalesce(p_input->>'purpose',r.purpose,'financial_document');
 v_hash:=encode(extensions.digest(p_input::text,'sha256'),'hex');
 select * into prior from public.invoice_capture_write_receipts where review_id=v_id and request_id=v_request;
 if found then
  if prior.input_hash<>v_hash then raise exception using errcode='23505',message='conflict: Retry input changed'; end if;
  return prior.receipt;
 end if;
 if v_action='create' then
  if r.id is not null or p_input->>'revision'<>'0' then raise exception using errcode='23505',message='conflict: Review already exists'; end if;
  if coalesce(p_input->>'sourcePath','') not like 'org/'||v_org::text||'/%'
   or p_input->>'sourcePath' ~ '(\\|(^|/)\.{1,2}(/|$)|//)' or length(p_input->>'sourcePath')>512
   or coalesce(p_input->>'sourceHash','')!~'^[a-f0-9]{64}$' then
   raise exception using errcode='42501',message='forbidden: Source unavailable';
  end if;
 else
  if r.id is null then raise exception using errcode='42501',message='forbidden: Review unavailable'; end if;
  if exists(select 1 from public.invoice_purchase_reviews where invoice_id=v_id and state in ('confirmed','linked','rejected')) then
   raise exception using errcode='23505',message='conflict: A purchase decision already exists; reload the review';
  end if;
  if r.state in ('confirmed','linked','rejected') or r.revision<>(p_input->>'revision')::integer then
   raise exception using errcode='23505',message='conflict: Review changed; reload before saving';
  end if;
 end if;
 if v_action in ('create','save','confirm') then
  if p_input#>>'{document,version}' is distinct from 'invoice-document-v2' or p_input#>>'{document,authority}' is distinct from 'draft'
   or jsonb_typeof(p_input#>'{document,lines}') is distinct from 'array'
   or jsonb_array_length(p_input#>'{document,lines}')>1000
   or (v_action<>'create' and (jsonb_typeof(p_input->'choices') is distinct from 'array'
    or jsonb_array_length(p_input->'choices')>1000 or jsonb_typeof(p_input->'checkedSource') is distinct from 'boolean')) then
   raise exception using errcode='22023',message='invalid: Capture document required';
  end if;
 end if;
 if v_action='create' then
  insert into public.invoice_capture_reviews(id,organization_id,created_by,source_path,source_hash,original_document,document,purpose)
   values(v_id,v_org,auth.uid(),p_input->>'sourcePath',p_input->>'sourceHash',p_input->'document',p_input->'document',v_purpose) returning * into r;
 else
  if v_action='confirm' then
   if v_purpose in ('shipment','cancellation') then
    raise exception 'invalid: Shipment and cancellation notices require separate reconciliation' using errcode='22023'; end if;
   c:=p_input->'confirmation'; ident:=c->'identity';
   -- Bound caller-controlled numeric identity before casts, sign checks or exponentiation.
   if jsonb_typeof(ident->'exponent') is distinct from 'number'
    or coalesce(ident->>'exponent','')!~'^(0|[1-9]|1[0-8])$'
    or jsonb_typeof(ident->'grossMinor') is distinct from 'string'
    or coalesce(ident->>'grossMinor','')!~'^(0|-?[1-9][0-9]{0,37})$' then
    raise exception 'invalid: Bounded exact financial identity required' using errcode='22023'; end if;
   if c->>'invoiceId' is distinct from v_id::text or c->>'action' is distinct from 'post'
    or p_input->>'sourceHash' is distinct from r.source_hash or p_input->>'checkedSource' is distinct from 'true'
    or ident->>'businessDate' is distinct from p_input#>>'{document,invoice_date}'
    or ident->>'currency' is distinct from p_input#>>'{document,currency}'
    or ident->>'supplier' is distinct from p_input#>>'{document,vendor_name}' then
    raise exception using errcode='22023',message='invalid: Review the original document before confirming';
   end if;
   v_type:=p_input#>>'{document,document_type}';
   v_measure:=case when v_purpose='order_confirmation' then 'order_commitment' else case v_type when 'credit_note' then 'supplier_credit' when 'statement' then
     case when (ident->>'grossMinor')::numeric<0 then 'cash_refund' else 'cash_settlement' end else 'verified_purchase' end end;
   if (v_purpose='financial_document' and coalesce(v_type,'') not in ('invoice','receipt','credit_note','statement'))
     or (v_purpose='order_confirmation' and coalesce(v_type,'') not in ('invoice','receipt','unknown'))
     or c#>>'{purchase,evidence,documentType}' is distinct from (case when v_purpose='order_confirmation' then 'other' when v_type='statement' then 'payment_statement' else v_type end)
     or (v_type='statement' and p_input->'paymentEvidenceChecked' is distinct from 'true'::jsonb)
     or exists(select 1 from jsonb_array_elements(c#>'{purchase,facts}') f where f->>'measureKind' is distinct from v_measure) then
    raise exception 'invalid: Explicit financial document and payment evidence required' using errcode='22023'; end if;
   if p_input#>'{document,currency_exponent}' is distinct from ident->'exponent'
    or ident->>'reference' is distinct from p_input#>>'{document,invoice_number}'
    or jsonb_typeof(p_input#>'{document,amounts,gross}') is distinct from 'string'
    or coalesce(length(p_input#>>'{document,amounts,gross}'),0) not between 1 and 80
    or coalesce(p_input#>>'{document,amounts,gross}','')!~'^-?(0|[1-9][0-9]*)(\.[0-9]+)?$' then
    raise exception 'invalid: Financial identity must match the reviewed source amount and reference' using errcode='22023'; end if;
   if (p_input#>>'{document,amounts,gross}')::numeric * power(10::numeric,(ident->>'exponent')::integer) <> (ident->>'grossMinor')::numeric then
    raise exception 'invalid: Financial lines must reconcile to the original document amount' using errcode='22023'; end if;
   -- Legacy invoices require a date and only hold two decimal places. Exact money stays in P02.
   insert into public.invoices(id,organization_id,vendor_name,invoice_date,file_url,parsed_lines,total_amount)
    values(v_id,v_org,ident->>'supplier',(ident->>'businessDate')::date,r.source_path,'[]',null)
    on conflict(id) do nothing;
   if not exists(select 1 from public.invoices where id=v_id and organization_id=v_org and file_url=r.source_path) then
    raise exception using errcode='42501',message='forbidden: Invoice unavailable';
   end if;
   update public.invoices set vendor_name=ident->>'supplier',invoice_date=(ident->>'businessDate')::date
    where id=v_id and organization_id=v_org;
   v_claim:=(p_input->>'linkClaimId')::uuid;
   if v_claim is not null then
    -- Explicit whole-purchase linking only. Never invent a partial line allocation.
    if not exists(select 1 from public.purchase_source_claims where id=v_claim and organization_id=v_org
      and match_identity->>'currency'=ident->>'currency' and match_identity->>'exponent'=ident->>'exponent'
      and match_identity->>'grossMinor'=ident->>'grossMinor'
      and lower(btrim(match_identity->>'supplier'))=lower(btrim(ident->>'supplier'))) then
     raise exception using errcode='22023',message='invalid: Choose a purchase with the same supplier, currency and original gross';
    end if;
    if not exists(select 1 from public.spend_events where claim_id=v_claim and organization_id=v_org and measure_kind=v_measure) then
     raise exception 'invalid: Choose an original fact of the same financial kind' using errcode='22023'; end if;
    select jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_id,'action','link','identity',ident,
     'claimId',v_claim,'documentType',case when v_purpose='order_confirmation' then 'other' when v_type='statement' then 'payment_statement' else v_type end,'lines',jsonb_agg(jsonb_build_object(
      'eventId',e.id,'lineId',e.source_line_id,'amountMinor',e.amount_minor::text,'quantity',e.exact_quantity,
      'inventoryChangeId',null,'orderLineId',null) order by e.id)) into c
     from public.spend_events e where e.organization_id=v_org and e.claim_id=v_claim
       and e.measure_kind=v_measure;
   end if;
   response:=public.confirm_purchase_invoice_v1(jsonb_build_object('command',c,'sourceHash',r.source_hash,'expectedFilePath',r.source_path));
  elsif v_action='reject' and exists(select 1 from public.invoices where id=v_id and organization_id=v_org) then
   perform public.confirm_purchase_invoice_v1(jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_id,'action','reject'),
     'sourceHash',r.source_hash,'expectedFilePath',r.source_path));
  end if;
  update public.invoice_capture_reviews set
    purpose=case when v_action='reject' then purpose else v_purpose end,
    document=case when v_action='reject' then document else p_input->'document' end,
    choices=case when v_action='reject' then choices else p_input->'choices' end,
    payment_evidence_checked=case when v_action='reject' then payment_evidence_checked else coalesce((p_input->>'paymentEvidenceChecked')::boolean,false) end,
    checked_source=case when v_action='reject' then checked_source else (p_input->>'checkedSource')::boolean end,
    state=case when v_action='reject' then 'rejected' when v_action='confirm' then response->>'state' else 'pending' end,
    result=case when v_action='confirm' then response else null end,revision=revision+1,updated_at=now()
    where id=v_id returning * into r;
 end if;
 response:=public.invoice_capture_json_v1(r);
 insert into public.invoice_capture_write_receipts values(v_id,v_request,v_hash,response);
 return response;
end $$;

create or replace function public.gmail_stage_review_v1(p_connection uuid,p_token uuid,p_intake uuid,p_part uuid,p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare i public.source_intake; p public.source_document_parts; c public.source_connections; rid uuid:=gen_random_uuid();
begin
 i:=public.gmail_assert_claim_v1(p_connection,p_token,p_intake);
 select * into strict c from public.source_connections where id=i.connection_id;
 select * into p from public.source_document_parts where id=p_part and connection_id=i.connection_id and object_id=i.object_id for update;
 if not found then raise exception 'forbidden: Source part unavailable' using errcode='42501'; end if;
 if p.review_id is not null then return p.review_id; end if;
 if jsonb_typeof(p_input) is distinct from 'object' or p_input-array['document','retainedHash','sourceRevision','receivedAt','kind']<>'{}'::jsonb
  or p_input#>>'{document,version}' is distinct from 'invoice-document-v2' or p_input#>>'{document,authority}' is distinct from 'draft'
  or jsonb_typeof(p_input#>'{document,lines}') is distinct from 'array' or jsonb_array_length(p_input#>'{document,lines}')>1000
  or coalesce(p_input->>'retainedHash','')!~'^[a-f0-9]{64}$' or octet_length(p_input::text)>1048576
  or coalesce(p_input->>'sourceRevision','')!~'^[0-9]+$' or length(p_input->>'sourceRevision')>40
  or coalesce(p_input->>'kind','') not in ('invoice','receipt','order_confirmation','shipment','cancellation','credit','unknown')
  or not exists(select 1 from public.source_extraction_calls where part_id=p.id and response is not null)
  or exists(select 1 from public.source_extraction_calls where part_id=p.id and response is null)
  or not exists(select 1 from storage.objects where bucket_id='invoices' and name=p.source_path)
  or (p.mime<>'text/plain' and p_input->>'retainedHash'<>p.source_hash) then
  raise exception 'invalid: Retained, metered draft evidence required' using errcode='22023'; end if;
 insert into public.invoice_capture_reviews(id,organization_id,created_by,source_path,source_hash,original_document,document,purpose)
  values(rid,c.organization_id,c.operator_id,p.source_path,p_input->>'retainedHash',p_input->'document',p_input->'document',
    case when p_input->>'kind' in ('order_confirmation','shipment','cancellation') then p_input->>'kind' else 'financial_document' end);
 update public.source_document_parts set review_id=rid,retained_hash=p_input->>'retainedHash',source_revision=p_input->>'sourceRevision',
  source_received_at=(p_input->>'receivedAt')::timestamptz,evidence_kind=p_input->>'kind' where id=p.id;
 return rid;
end $$;

notify pgrst, 'reload schema';
commit;

-- PM-680: explicit shipment-to-order evidence association through the existing private review writer.
-- No new financial/stock ledger, allocation, grant, order status or inferred source values.
begin;
create or replace function public.write_invoice_capture_v2(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 v_org uuid:=public.current_organization_id(); v_id uuid; v_request uuid; v_action text; v_hash text;
 r public.invoice_capture_reviews%rowtype; prior public.invoice_capture_write_receipts%rowtype;
 v_choice jsonb; v_orders jsonb:='[]'; v_seen text[]:='{}'; v_target public.spend_events%rowtype;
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
   if v_purpose='shipment' then
    if p_input->>'sourceHash' is distinct from r.source_hash or p_input->>'checkedSource' is distinct from 'true'
      or p_input->'confirmation' is not null or p_input->>'linkClaimId' is not null then
     raise exception 'invalid: Shipment linking requires checked source evidence without a financial command' using errcode='22023'; end if;
    -- Retain unknown money/date/quantity. This association creates no legacy invoice,
    -- financial claim/allocation, stock movement, ETA or provider order status.
    if nullif(btrim(p_input#>>'{document,vendor_name}'),'') is null
      or coalesce(p_input#>>'{document,document_type}','') not in ('unknown','invoice','receipt')
      or p_input#>'{document,completeness,all_lines_visible}' is distinct from 'true'::jsonb
      or p_input#>'{document,completeness,input_truncated}' is distinct from 'false'::jsonb
      or p_input#>'{document,completeness,page_count}' is distinct from p_input#>'{document,completeness,pages_read}'
      or jsonb_typeof(p_input#>'{document,completeness,page_count}') is distinct from 'number'
      or coalesce(p_input#>>'{document,completeness,page_count}','')!~'^[1-9][0-9]{0,3}$'
      or p_input#>'{document,unsupported_fields}' is distinct from '[]'::jsonb
      or jsonb_array_length(p_input#>'{document,lines}')<1
      or jsonb_array_length(p_input->'choices')<>jsonb_array_length(p_input#>'{document,lines}')
      or (p_input#>>'{document,completeness,declared_line_count}' is not null and
        p_input#>>'{document,completeness,declared_line_count}'<>jsonb_array_length(p_input#>'{document,lines}')::text) then
     raise exception 'invalid: Check supplier, all shipment pages and each order match' using errcode='22023'; end if;
    perform 1 from storage.objects where bucket_id='invoices' and name=r.source_path for key share;
    if not found then raise exception 'forbidden: Retained shipment source unavailable' using errcode='42501'; end if;
    for v_choice in select value from jsonb_array_elements(p_input->'choices') loop
     perform public.purchase_assert_object_v1(v_choice,
      array['lineId','inventoryItemId','numerator','denominator','financialEventId','orderAmount','refundAllocations'],
      array['lineId','inventoryItemId','numerator','denominator','financialEventId']);
     if coalesce(length(v_choice->>'lineId'),0) not between 1 and 100 or v_choice->>'lineId'=any(v_seen)
       or (select count(*) from jsonb_array_elements(p_input#>'{document,lines}') l where l->>'id'=v_choice->>'lineId')<>1
       or coalesce(v_choice->>'orderAmount','')<>''
       or coalesce(v_choice->'refundAllocations','[]'::jsonb)<>'[]'::jsonb then
      raise exception 'invalid: Shipment lines require unique order references without financial allocations' using errcode='22023'; end if;
     v_seen:=array_append(v_seen,v_choice->>'lineId');
     select * into v_target from public.spend_events where id=(v_choice->>'financialEventId')::uuid and organization_id=v_org;
     if not found then raise exception 'forbidden: Original shipment order unavailable' using errcode='42501'; end if;
     if v_target.verification_state<>'verified' or v_target.measure_kind<>'order_commitment'
       or v_target.original_event_id is not null or v_target.amount_minor<=0
       or lower(btrim(v_target.vendor_name)) is distinct from lower(btrim(p_input#>>'{document,vendor_name}'))
       or (p_input#>>'{document,currency}' is not null and p_input#>>'{document,currency}'<>v_target.currency)
       or (v_choice->>'inventoryItemId' is not null and (v_choice->>'inventoryItemId')::uuid is distinct from v_target.inventory_item_id) then
      raise exception 'invalid: Match the shipment to a compatible original order' using errcode='22023'; end if;
     v_orders:=v_orders||jsonb_build_array(jsonb_build_object('lineId',v_choice->>'lineId','eventId',v_target.id,'claimId',v_target.claim_id));
    end loop;
    response:=jsonb_build_object('version','purchase-review-shipment-v1','state','linked','kind','shipment_evidence','reviewId',r.id,'orderEvents',v_orders);
   else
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
   v_measure:=case when v_purpose in ('order_confirmation','cancellation') then 'order_commitment' else case v_type when 'credit_note' then 'supplier_credit' when 'statement' then
     case when (ident->>'grossMinor')::numeric<0 then 'cash_refund' else 'cash_settlement' end else 'verified_purchase' end end;
   if (v_purpose='financial_document' and coalesce(v_type,'') not in ('invoice','receipt','credit_note','statement'))
     or (v_purpose in ('order_confirmation','cancellation') and coalesce(v_type,'') not in ('invoice','receipt','unknown'))
     or c#>>'{purchase,evidence,documentType}' is distinct from (case when v_purpose in ('order_confirmation','cancellation') then 'other' when v_type='statement' then 'payment_statement' else v_type end)
     or (v_type='statement' and p_input->'paymentEvidenceChecked' is distinct from 'true'::jsonb)
     or exists(select 1 from jsonb_array_elements(c#>'{purchase,facts}') f where f->>'measureKind' is distinct from v_measure) then
    raise exception 'invalid: Explicit financial document and payment evidence required' using errcode='22023'; end if;
   if v_purpose='cancellation' and (
     (ident->>'grossMinor')::numeric>=0
     or coalesce(jsonb_array_length(c->'links'),0)<>0
     or exists(select 1 from jsonb_array_elements(c#>'{purchase,facts}') f
       where coalesce(f#>>'{money,amountMinor}','')!~'^-[1-9][0-9]{0,37}$'
        or f->'quantity' is distinct from 'null'::jsonb
        or f->'mapping' is distinct from 'null'::jsonb
        or not exists(select 1 from public.spend_events e where e.organization_id=v_org
          and e.id=(f->>'originalEventId')::uuid and e.original_event_id is null
          and e.verification_state='verified' and e.measure_kind='order_commitment' and e.amount_minor>0))
   ) then raise exception 'invalid: Cancellation requires a negative amount linked to its original order' using errcode='22023'; end if;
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
    if v_purpose='cancellation' and exists (
      select 1 from
        (select f->>'originalEventId' original,sum((f#>>'{money,amountMinor}')::numeric) amount
         from jsonb_array_elements(c#>'{purchase,facts}') f group by 1) reviewed
      full join
        (select original_event_id::text original,sum(amount_minor) amount from public.spend_events
         where organization_id=v_org and claim_id=v_claim and measure_kind='order_commitment' group by 1) recorded
      on reviewed.original=recorded.original
      where reviewed.amount is distinct from recorded.amount
    ) then raise exception 'invalid: Duplicate cancellation must match the same original order amounts' using errcode='22023'; end if;
    select jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_id,'action','link','identity',ident,
     'claimId',v_claim,'documentType',case when v_purpose in ('order_confirmation','cancellation') then 'other' when v_type='statement' then 'payment_statement' else v_type end,'lines',jsonb_agg(jsonb_build_object(
      'eventId',e.id,'lineId',e.source_line_id,'amountMinor',e.amount_minor::text,'quantity',e.exact_quantity,
      'inventoryChangeId',null,'orderLineId',null) order by e.id)) into c
     from public.spend_events e where e.organization_id=v_org and e.claim_id=v_claim
       and e.measure_kind=v_measure;
   end if;
   response:=public.confirm_purchase_invoice_v1(jsonb_build_object('command',c,'sourceHash',r.source_hash,'expectedFilePath',r.source_path));
   end if;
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
 response:=public.invoice_capture_json_v2(r);
 insert into public.invoice_capture_write_receipts values(v_id,v_request,v_hash,response);
 return response;
end $$;
notify pgrst, 'reload schema';
commit;

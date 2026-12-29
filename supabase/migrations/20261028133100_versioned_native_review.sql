-- PM-680: keep strict v1 web responses compatible during deployment and rollback.
-- v2 is the single review writer; v1 remains a response-shape adapter to that same transaction.
begin;
create or replace function public.invoice_capture_json_v1(r public.invoice_capture_reviews) returns jsonb
language sql immutable set search_path='' as $$
 select jsonb_build_object('id',r.id,'revision',r.revision,'state',r.state,'sourcePath',r.source_path,'sourceHash',r.source_hash,
 'original',r.original_document,'document',r.document,'choices',r.choices,'checkedSource',r.checked_source,
 'paymentEvidenceChecked',r.payment_evidence_checked,'result',r.result,'updatedAt',r.updated_at)
$$;

create or replace function public.invoice_capture_json_v2(r public.invoice_capture_reviews) returns jsonb
language sql stable set search_path='' as $$
 select jsonb_build_object('id',r.id,'revision',r.revision,'state',r.state,'sourcePath',r.source_path,'sourceHash',r.source_hash,
 'original',r.original_document,'document',r.document,'choices',r.choices,'checkedSource',r.checked_source,
 'paymentEvidenceChecked',r.payment_evidence_checked,'purpose',r.purpose,
 'sourceKind',(select p.evidence_kind from public.source_document_parts p where p.review_id=r.id and p.organization_id=r.organization_id order by p.id limit 1),
 'result',r.result,'updatedAt',r.updated_at)
$$;
revoke all on function public.invoice_capture_json_v2(public.invoice_capture_reviews) from public,anon,authenticated,service_role;

create or replace function public.write_invoice_capture_v2(p_input jsonb) returns jsonb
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
 response:=public.invoice_capture_json_v2(r);
 insert into public.invoice_capture_write_receipts values(v_id,v_request,v_hash,response);
 return response;
end $$;
revoke all on function public.write_invoice_capture_v2(jsonb) from public,anon,authenticated,service_role;
grant execute on function public.write_invoice_capture_v2(jsonb) to authenticated;

create or replace function public.write_invoice_capture_v1(p_input jsonb) returns jsonb
language sql security definer set search_path='' as $$
 select public.write_invoice_capture_v2(p_input)-'purpose'-'sourceKind'
$$;

create function public.load_invoice_capture_v2(p_id uuid default null,p_after uuid default null,p_query text default '',p_products uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb; r public.invoice_capture_reviews;
begin
 -- The existing reader enforces operator, tenant, capability and private product access.
 result:=public.load_invoice_capture_v1(p_id,p_after,p_query,p_products);
 if p_id is null then return result; end if;
 select * into r from public.invoice_capture_reviews where id=p_id and organization_id=public.current_organization_id()
  and revision=(result#>>'{draft,revision}')::integer;
 if not found then raise exception 'conflict: Review changed; reload before saving' using errcode='23505'; end if;
 return jsonb_set(result,'{draft}',public.invoice_capture_json_v2(r));
end $$;
revoke all on function public.load_invoice_capture_v2(uuid,uuid,text,uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.load_invoice_capture_v2(uuid,uuid,text,uuid[]) to authenticated;
notify pgrst, 'reload schema';
commit;

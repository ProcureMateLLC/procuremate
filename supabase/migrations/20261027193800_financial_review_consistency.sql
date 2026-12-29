-- PM-656: keep the actual financial review amount bound to its source; reuse the protected retained-file consumer.
begin;
create or replace function public.load_purchase_review_targets_v1(p_review uuid,p_kind text default null,p_query text default '',p_after uuid default null,p_ids uuid[] default '{}') returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); rows jsonb; next_id uuid;
begin
 perform public.invoice_capture_assert_access_v1();
 if not exists(select 1 from public.invoice_capture_reviews where id=p_review and organization_id=v_org) then
  raise exception 'forbidden: Review unavailable' using errcode='42501'; end if;
 if coalesce(length(p_query),101)>100 or coalesce(cardinality(p_ids),1001)>1000
  or (p_kind is not null and p_kind not in ('verified_purchase','cash_settlement','order_commitment'))
  or (cardinality(p_ids)=0 and p_kind is null) then raise exception 'invalid: Bounded financial search required' using errcode='22023'; end if;
 if cardinality(p_ids)>0 and exists(select 1 from unnest(p_ids) requested where not exists(
  select 1 from public.spend_events e where e.id=requested and e.organization_id=v_org and e.verification_state='verified' and e.vendor_name is not null
   and e.original_event_id is null and e.amount_minor>0 and e.measure_kind in ('verified_purchase','cash_settlement','order_commitment'))) then
  raise exception 'forbidden: Original financial fact unavailable' using errcode='42501'; end if;
 with selected as (
  select e.*,c.match_identity->>'reference' reference from public.spend_events e
   join public.purchase_source_claims c on c.id=e.claim_id and c.organization_id=e.organization_id
   where e.organization_id=v_org and e.verification_state='verified' and e.vendor_name is not null and e.original_event_id is null and e.amount_minor>0
    and e.measure_kind in ('verified_purchase','cash_settlement','order_commitment')
    and ((cardinality(p_ids)>0 and e.id=any(p_ids)) or (cardinality(p_ids)=0 and e.measure_kind=p_kind
      and (p_after is null or e.id>p_after) and (p_query='' or strpos(lower(concat_ws(' ',e.vendor_name,e.item_name,c.match_identity->>'reference')),lower(p_query))>0)))
   order by e.id limit case when cardinality(p_ids)>0 then 1000 else 51 end
 ) select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'measureKind',e.measure_kind,'amountMinor',e.amount_minor::text,
   'currency',e.currency,'exponent',e.currency_exponent,'supplier',e.vendor_name,'reference',e.reference,'businessDate',e.business_date,
   'inventoryItemId',e.inventory_item_id,'itemName',e.item_name,'category',e.category,'unit',e.tracking_unit,'buyerUserId',e.buyer_user_id,
   'allocations',(select coalesce(jsonb_agg(jsonb_build_object('targetEventId',a.related_event_id,'amountMinor',a.amount_minor::text) order by a.id),'[]')
     from public.spend_evidence_allocations a where a.organization_id=v_org and a.spend_event_id=e.id and a.allocation_basis='financial_fact')) order by e.id),'[]') into rows from selected e;
 if cardinality(p_ids)=0 and jsonb_array_length(rows)>50 then next_id:=(rows->49->>'id')::uuid; rows:=rows-50; end if;
 return jsonb_build_object('targets',rows,'next',next_id);
end $$;
create or replace function public.write_invoice_capture_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 v_org uuid:=public.current_organization_id(); v_id uuid; v_request uuid; v_action text; v_hash text;
 r public.invoice_capture_reviews%rowtype; prior public.invoice_capture_write_receipts%rowtype;
 c jsonb; response jsonb; ident jsonb; v_claim uuid; v_type text; v_measure text;
begin
 perform public.invoice_capture_assert_access_v1();
 perform public.purchase_assert_object_v1(p_input,array['id','requestId','revision','action','document','choices','checkedSource','sourcePath','sourceHash','confirmation','linkClaimId','paymentEvidenceChecked'],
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
  insert into public.invoice_capture_reviews(id,organization_id,created_by,source_path,source_hash,original_document,document)
   values(v_id,v_org,auth.uid(),p_input->>'sourcePath',p_input->>'sourceHash',p_input->'document',p_input->'document') returning * into r;
 else
  if v_action='confirm' then
   c:=p_input->'confirmation'; ident:=c->'identity';
   if c->>'invoiceId' is distinct from v_id::text or c->>'action' is distinct from 'post'
    or p_input->>'sourceHash' is distinct from r.source_hash or p_input->>'checkedSource' is distinct from 'true'
    or ident->>'businessDate' is distinct from p_input#>>'{document,invoice_date}'
    or ident->>'currency' is distinct from p_input#>>'{document,currency}'
    or ident->>'supplier' is distinct from p_input#>>'{document,vendor_name}' then
    raise exception using errcode='22023',message='invalid: Review the original document before confirming';
   end if;
   v_type:=p_input#>>'{document,document_type}';
   v_measure:=case v_type when 'credit_note' then 'supplier_credit' when 'statement' then
     case when (ident->>'grossMinor')::numeric<0 then 'cash_refund' else 'cash_settlement' end else 'verified_purchase' end;
   if v_type not in ('invoice','receipt','credit_note','statement')
     or c#>>'{purchase,evidence,documentType}' is distinct from (case when v_type='statement' then 'payment_statement' else v_type end)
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
    select jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_id,'action','link','identity',ident,
     'claimId',v_claim,'documentType',case when v_type='statement' then 'payment_statement' else v_type end,'lines',jsonb_agg(jsonb_build_object(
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
create or replace function public.import_purchase_record_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 v_org uuid := public.current_organization_id(); r jsonb; decision jsonb; identity jsonb;
 v_namespace text; v_hash text; v_invoice uuid; v_kind text; v_amount numeric;
 original public.spend_events%rowtype; existing public.invoices%rowtype;
 v_post jsonb; v_command jsonb; v_links jsonb := '[]'::jsonb; v_claim uuid; v_result jsonb; v_record_hash text;
begin
 perform public.invoice_capture_assert_access_v1();
 perform public.purchase_assert_object_v1(p_input,array['version','namespace','record','review'],array['version','namespace','record','review']);
 r := p_input->'record'; decision := p_input->'review'; v_namespace := p_input->>'namespace';
 if p_input->>'version' is distinct from 'manual-purchase-import-v1' or octet_length(p_input::text)>16384
   or jsonb_typeof(p_input->'namespace')<>'string' or coalesce(v_namespace,'') !~ '^[a-z0-9][a-z0-9_-]{0,63}$' then
  raise exception using errcode='22023',message='invalid: Stable manual source namespace required';
 end if;
 perform public.purchase_assert_object_v1(r,array['id','kind','date','supplier','currency','exponent','amountMinor','reference','description','category','relatedRecordId'],
  array['id','kind','date','supplier','currency','exponent','amountMinor','reference','description','category','relatedRecordId']);
 perform public.purchase_assert_object_v1(decision,array['distinctPurchase','linkClaimId','originalEventId','paymentTargetId','ownPersonalization'],
  array['distinctPurchase','linkClaimId','originalEventId','paymentTargetId','ownPersonalization']);
 if jsonb_typeof(r->'id')<>'string' or coalesce(length(btrim(r->>'id')),0) not between 1 and 150
   or jsonb_typeof(r->'supplier')<>'string' or coalesce(length(btrim(r->>'supplier')),0) not between 1 and 300
   or coalesce(r->>'kind','') not in ('purchase','payment','credit','refund')
   or coalesce(r->>'date','') !~ '^\d{4}-\d{2}-\d{2}$'
   or jsonb_typeof(r->'amountMinor')<>'string' or coalesce(r->>'amountMinor','') !~ '^(0|-?[1-9][0-9]{0,37})$'
   or coalesce(r->>'currency','') !~ '^[A-Z]{3}$' or jsonb_typeof(r->'exponent')<>'number'
   or coalesce(r->>'exponent','') !~ '^(0|[1-9]|1[0-8])$'
   or jsonb_typeof(decision->'distinctPurchase')<>'boolean' or jsonb_typeof(decision->'ownPersonalization')<>'boolean'
   or jsonb_typeof(decision->'linkClaimId') not in ('string','null')
   or jsonb_typeof(decision->'originalEventId') not in ('string','null')
   or jsonb_typeof(decision->'paymentTargetId') not in ('string','null') then
  raise exception using errcode='22023',message='invalid: Exact classified financial record required';
 end if;
 if exists(select 1 from jsonb_each(r) where key in ('reference','description','category','relatedRecordId')
   and (jsonb_typeof(value) not in ('string','null') or length(value#>>'{}')>300)) then
  raise exception using errcode='22023',message='invalid: Bounded optional source fields required';
 end if;
 perform (r->>'date')::date;
 v_kind := r->>'kind'; v_amount := (r->>'amountMinor')::numeric;
 if (v_kind in ('credit','refund') and v_amount>0) or (v_kind in ('purchase','payment') and v_amount<0)
   or (v_kind not in ('credit','refund') and decision->>'originalEventId' is not null)
   or (v_kind not in ('payment','refund') and decision->>'paymentTargetId' is not null) then
  raise exception using errcode='22023',message='invalid: Purchases, payments and amendments must remain separate';
 end if;
 if v_kind in ('credit','refund') then
  select * into original from public.spend_events where organization_id=v_org and id=(decision->>'originalEventId')::uuid
    and verification_state='verified' and original_event_id is null
    and measure_kind=case when v_kind='credit' then 'verified_purchase' else 'cash_settlement' end;
  if not found then raise exception using errcode='42501',message='forbidden: Original financial fact unavailable'; end if;
  if original.currency<>r->>'currency' or original.currency_exponent<>(r->>'exponent')::integer
    or lower(btrim(original.vendor_name)) is distinct from lower(btrim(r->>'supplier'))
    or (r->>'category' is not null and r->>'category' is distinct from original.category) then
   raise exception using errcode='22023',message='invalid: Amendment must preserve original dimensions';
  end if;
 end if;
 -- Stable economic identity spans overlapping files; never filename, file hash or row number.
 v_hash := encode(extensions.digest(jsonb_build_array(v_org,v_namespace,r->>'id')::text,'sha256'),'hex');
 v_invoice := (substr(v_hash,1,12)||'5'||substr(v_hash,14,3)||'8'||substr(v_hash,18,15))::uuid;
 perform pg_advisory_xact_lock(hashtextextended(v_org::text||':purchase-review',0));
 v_record_hash := encode(extensions.digest(r::text,'sha256'),'hex');
 if exists(select 1 from public.invoice_purchase_reviews where invoice_id=v_invoice and organization_id=v_org
   and manual_record_hash is not null and manual_record_hash<>v_record_hash) then
  raise exception using errcode='23505',message='conflict: Stable imported record changed';
 end if;
 insert into public.invoices(id,organization_id,vendor_name,invoice_date,parsed_lines,total_amount)
   values(v_invoice,v_org,r->>'supplier',(r->>'date')::date,'[]',null) on conflict(id) do nothing;
 select * into existing from public.invoices where id=v_invoice and organization_id=v_org;
 if not found or existing.file_url is not null or existing.vendor_name is distinct from r->>'supplier'
   or existing.invoice_date is distinct from (r->>'date')::date then
  raise exception using errcode='23505',message='conflict: Stable imported record changed';
 end if;
 identity := jsonb_build_object('supplier',r->>'supplier','reference',r->'reference','businessDate',r->>'date',
   'currency',r->>'currency','exponent',r->'exponent','grossMinor',r->>'amountMinor');
 v_claim := (decision->>'linkClaimId')::uuid;
 if v_claim is not null then
  if (decision->>'distinctPurchase')::boolean or not exists(
    select 1 from public.purchase_source_claims where id=v_claim and organization_id=v_org
      and match_identity->>'currency'=r->>'currency' and match_identity->'exponent'=r->'exponent'
      and match_identity->>'grossMinor'=r->>'amountMinor'
      and lower(btrim(match_identity->>'supplier'))=lower(btrim(r->>'supplier'))) then
   raise exception using errcode='22023',message='invalid: Choose an exact matching purchase';
  end if;
  select jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_invoice,'action','link','identity',identity,
    'claimId',v_claim,'documentType',case v_kind when 'purchase' then 'invoice' when 'credit' then 'credit_note' else 'payment_statement' end,'lines',jsonb_agg(jsonb_build_object('eventId',id,'lineId',source_line_id,
    'amountMinor',amount_minor::text,'quantity',exact_quantity,'inventoryChangeId',null,'orderLineId',null) order by id)) into v_command
    from public.spend_events where organization_id=v_org and claim_id=v_claim and measure_kind=case v_kind when 'purchase' then 'verified_purchase' when 'credit' then 'supplier_credit' when 'payment' then 'cash_settlement' else 'cash_refund' end;
 else
  if decision->>'paymentTargetId' is not null then
   v_links := jsonb_build_array(jsonb_build_object('sourceLineId','record','targetEventId',decision->>'paymentTargetId','amountMinor',r->>'amountMinor'));
  end if;
  v_post := jsonb_build_object('version','restock-v2-binding-2026-10-25-draft.1',
    'source',jsonb_build_object('provider','manual','connectionId',null,'objectId','invoice:'||v_invoice::text,'revision','1'),
    'evidence',jsonb_build_object('documentId','manual-record:'||v_hash,'documentType',case v_kind when 'purchase' then 'invoice' when 'credit' then 'credit_note' else 'payment_statement' end,
      'invoiceId',v_invoice,'transformVersion','manual-purchase-import-v1'),
    'businessDate',r->>'date','occurredAt',null,'buyerUserId',original.buyer_user_id,
    'eligibility',jsonb_build_object('ownAnalytics',true,'ownPersonalization',(decision->>'ownPersonalization')::boolean,'crossOrg',false,'modelTraining',false),
    'facts',jsonb_build_array(jsonb_build_object('lineId','record','measureKind',case v_kind when 'purchase' then 'verified_purchase' when 'payment' then 'cash_settlement' when 'credit' then 'supplier_credit' else 'cash_refund' end,
      'money',jsonb_build_object('amountMinor',r->>'amountMinor','currency',r->>'currency','exponent',r->'exponent'),
      'amountBasis',case when v_kind in ('purchase','credit') then 'gross' else 'cash' end,
      'quantity',null,'unit',original.tracking_unit,'inventoryItemId',original.inventory_item_id,'itemName',r->'description',
      'vendorName',r->>'supplier','category',case when original.id is not null then to_jsonb(original.category) else r->'category' end,
      'originalEventId',original.id,'merchandiseMinor',null,'adjustments','[]'::jsonb,'allocations','[]'::jsonb,
      'unallocatedMinor',r->>'amountMinor','mapping',null)));
  v_command := jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_invoice,'action','post','identity',identity,
    'purchase',v_post,'distinctPurchase',decision->'distinctPurchase','links',v_links);
 end if;
 -- File attachment/rights and receipt acknowledgment are P14 responsibilities.
 -- A record is not the whole file: reusing the file hash here would conflate rows.
 v_result := public.confirm_purchase_invoice_v1(jsonb_build_object('command',v_command,'sourceHash',null,'expectedFilePath',null));
 if v_result->>'state' in ('confirmed','linked') then
  update public.invoice_purchase_reviews set manual_record_hash=v_record_hash where invoice_id=v_invoice and organization_id=v_org;
 end if;
 return v_result;
end $$;
notify pgrst, 'reload schema';
commit;

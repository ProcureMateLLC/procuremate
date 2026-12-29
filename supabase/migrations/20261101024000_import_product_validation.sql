-- PM676: actual positive integration exposed missing allowed-field and removed_at checks.
-- PM676 source continuity through the existing protected financial writer.
-- No new mapping/catalog or stock effect. Legacy absent references stay absent.
begin;
create or replace function public.import_purchase_record_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 v_org uuid := public.current_organization_id(); r jsonb; decision jsonb; identity jsonb;
 v_namespace text; v_hash text; v_invoice uuid; v_kind text; v_amount numeric;
 original public.spend_events%rowtype; existing public.invoices%rowtype;
 v_item public.inventory_items; v_post jsonb; v_command jsonb; v_links jsonb := '[]'::jsonb; v_claim uuid; v_result jsonb; v_record_hash text;
begin
 perform public.invoice_capture_assert_access_v1();
 perform public.purchase_assert_object_v1(p_input,array['version','namespace','record','review'],array['version','namespace','record','review']);
 r := p_input->'record'; decision := p_input->'review'; v_namespace := p_input->>'namespace';
 if p_input->>'version' is distinct from 'manual-purchase-import-v1' or octet_length(p_input::text)>16384
   or jsonb_typeof(p_input->'namespace')<>'string' or coalesce(v_namespace,'') !~ '^[a-z0-9][a-z0-9_-]{0,63}$' then
  raise exception using errcode='22023',message='invalid: Stable manual source namespace required';
 end if;
 perform public.purchase_assert_object_v1(r,array['id','kind','date','supplier','currency','exponent','amountMinor','reference','description','category','relatedRecordId','inventoryItemId'],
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
 -- Explicit same-tenant identity only; never infer a product from free text.
 if r->>'inventoryItemId' is not null then
  if v_kind<>'purchase' then raise exception 'invalid: Product identity belongs to a purchase record' using errcode='22023'; end if;
  select * into v_item from public.inventory_items where id=(r->>'inventoryItemId')::uuid and organization_id=v_org and removed_at is null;
  if not found or v_item.canonical_item_id is null then raise exception 'forbidden: Exact product reference unavailable' using errcode='42501'; end if;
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
      'quantity',null,'unit',coalesce(original.tracking_unit,v_item.unit),'inventoryItemId',coalesce(original.inventory_item_id,v_item.id),'itemName',r->'description',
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

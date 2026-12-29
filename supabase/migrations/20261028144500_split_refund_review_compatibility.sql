-- PM-656: keep strict legacy review choices compatible with explicit split refunds.
-- The canonical v2 writer, stored choices, receipts and authorization are unchanged.
begin;
create or replace function public.invoice_capture_json_v1(r public.invoice_capture_reviews) returns jsonb
language sql immutable set search_path='' as $$
 select jsonb_build_object('id',r.id,'revision',r.revision,'state',r.state,'sourcePath',r.source_path,'sourceHash',r.source_hash,
 'original',r.original_document,'document',r.document,
 'choices',(select coalesce(jsonb_agg(case when jsonb_typeof(c)='object' then c-'refundAllocations' else c end order by ordinal),'[]'::jsonb)
   from jsonb_array_elements(r.choices) with ordinality as choices(c,ordinal)),
 'checkedSource',r.checked_source,'paymentEvidenceChecked',r.payment_evidence_checked,'result',r.result,'updatedAt',r.updated_at)
$$;

create or replace function public.write_invoice_capture_v1(p_input jsonb) returns jsonb
language sql security definer set search_path='' as $$
 with saved as materialized (select public.write_invoice_capture_v2(p_input) receipt)
 select jsonb_set(receipt-'purpose'-'sourceKind','{choices}',
   (select coalesce(jsonb_agg(case when jsonb_typeof(c)='object' then c-'refundAllocations' else c end order by ordinal),'[]'::jsonb)
    from jsonb_array_elements(receipt->'choices') with ordinality as choices(c,ordinal)))
 from saved
$$;
commit;

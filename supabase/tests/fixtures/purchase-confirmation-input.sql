\ir purchasing-evidence-input.sql
create function pg_temp.confirm_input(p_invoice uuid, p_kind text default 'verified_purchase', p_amount text default '10000')
returns jsonb language sql as $$
 select jsonb_build_object('command', jsonb_build_object(
   'version','purchase-confirmation-v1','invoiceId',p_invoice,'action','post','distinctPurchase',false,'links','[]'::jsonb,
   'identity',jsonb_build_object('supplier','Fixture Supply','reference','INV-1','businessDate','2025-02-28',
     'currency','USD','exponent',2,'grossMinor',p_amount),
   'purchase',jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(
     pg_temp.purchase_input('invoice:'||p_invoice::text),'{evidence,invoiceId}',to_jsonb(p_invoice)),
     '{facts,0,vendorName}','"Fixture Supply"'),'{facts,0,money,amountMinor}',to_jsonb(p_amount)),
     '{facts,0,allocations,0,amountMinor}',to_jsonb(p_amount)),
     '{facts,0,measureKind}',to_jsonb(p_kind)),
     '{facts,0,amountBasis}',to_jsonb(case when p_kind in ('cash_settlement','cash_refund') then 'cash' else 'gross' end)),
     '{evidence,documentId}',to_jsonb('invoice:'||p_invoice::text)),
     '{evidence,documentType}',to_jsonb(case p_kind when 'order_commitment' then 'other'
       when 'cash_settlement' then 'payment_statement' when 'cash_refund' then 'payment_statement'
       when 'supplier_credit' then 'credit_note' else 'invoice' end)),
     '{evidence,transformVersion}','"purchase-confirmation-v1"')),
   'sourceHash',null,'expectedFilePath',null)
$$;

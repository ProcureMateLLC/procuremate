create function pg_temp.purchase_input(p_object text default 'purchase-1') returns jsonb
language sql as $$
 select jsonb_set('{
   "version":"restock-v2-binding-2026-10-25-draft.1",
   "source":{"provider":"manual","connectionId":null,"objectId":"purchase-1","revision":"1"},
   "evidence":{"documentId":"invoice-1","documentType":"invoice","invoiceId":null,"transformVersion":"manual-v1"},
   "businessDate":"2025-02-28","occurredAt":null,"buyerUserId":null,
   "eligibility":{"ownAnalytics":true,"ownPersonalization":false,"crossOrg":false,"modelTraining":false},
   "facts":[{"lineId":"line-1","measureKind":"verified_purchase",
     "money":{"amountMinor":"100","currency":"USD","exponent":2},"amountBasis":"gross",
     "quantity":null,"unit":null,"inventoryItemId":null,"itemName":"Cable variant unknown",
     "vendorName":null,"category":null,"originalEventId":null,"merchandiseMinor":null,
     "adjustments":[],"allocations":[{"evidenceLineId":"1","amountMinor":"100","quantity":null,
       "orderLineId":null,"inventoryChangeId":null}],"unallocatedMinor":"0","mapping":null}]
 }'::jsonb, '{source,objectId}', to_jsonb(p_object))
$$;

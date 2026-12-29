-- PM-657: private capture drafts, not a ledger, catalog or source processor.
begin;
create table public.invoice_capture_reviews (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references public.users(id),
  source_path text not null,
  source_hash text not null check (source_hash ~ '^[a-f0-9]{64}$'),
  original_document jsonb not null,
  document jsonb not null,
  choices jsonb not null default '[]',
  checked_source boolean not null default false,
  revision integer not null default 1 check(revision>0),
  state text not null default 'pending' check(state in ('pending','needs_review','confirmed','linked','rejected')),
  result jsonb,
  updated_at timestamptz not null default now()
);
create index invoice_capture_org_idx on public.invoice_capture_reviews(organization_id,id);
alter table public.invoice_capture_reviews enable row level security;
revoke all on public.invoice_capture_reviews from public, anon, authenticated, service_role;
grant select on public.invoice_capture_reviews to authenticated;
create policy invoice_capture_private_read on public.invoice_capture_reviews for select to authenticated
 using(organization_id=public.current_organization_id() and public.is_owner_or_manager()
   and public.role_has_capability(auth.uid(),'invoice.confirm'));
create table public.invoice_capture_write_receipts (
  review_id uuid not null references public.invoice_capture_reviews(id) on delete cascade,
  request_id uuid not null, input_hash text not null, receipt jsonb not null,
  primary key(review_id,request_id)
);
alter table public.invoice_capture_write_receipts enable row level security;
revoke all on public.invoice_capture_write_receipts from public, anon, authenticated, service_role;

create function public.invoice_capture_assert_access_v1() returns void
language plpgsql stable security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'authenticated' or auth.uid() is null or public.current_organization_id() is null
  or public.is_owner_or_manager() is not true or public.role_has_capability(auth.uid(),'invoice.confirm') is not true then
  raise exception using errcode='42501',message='forbidden: Purchase review permission required';
 end if;
end $$;
revoke all on function public.invoice_capture_assert_access_v1() from public, anon, authenticated, service_role;

create function public.invoice_capture_json_v1(r public.invoice_capture_reviews) returns jsonb
language sql immutable set search_path='' as $$
 select jsonb_build_object('id',r.id,'revision',r.revision,'state',r.state,'sourcePath',r.source_path,'sourceHash',r.source_hash,
 'original',r.original_document,'document',r.document,'choices',r.choices,'checkedSource',r.checked_source,
 'result',r.result,'updatedAt',r.updated_at)
$$;
revoke all on function public.invoice_capture_json_v1(public.invoice_capture_reviews) from public, anon, authenticated, service_role;

create function public.write_invoice_capture_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 v_org uuid:=public.current_organization_id(); v_id uuid; v_request uuid; v_action text; v_hash text;
 r public.invoice_capture_reviews%rowtype; prior public.invoice_capture_write_receipts%rowtype;
 c jsonb; response jsonb; ident jsonb; v_claim uuid;
begin
 perform public.invoice_capture_assert_access_v1();
 perform public.purchase_assert_object_v1(p_input,array['id','requestId','revision','action','document','choices','checkedSource','sourcePath','sourceHash','confirmation','linkClaimId'],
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
     'claimId',v_claim,'documentType',p_input#>>'{document,document_type}','lines',jsonb_agg(jsonb_build_object(
      'eventId',e.id,'lineId',e.source_line_id,'amountMinor',e.amount_minor::text,'quantity',e.exact_quantity,
      'inventoryChangeId',null,'orderLineId',null) order by e.id)) into c
     from public.spend_events e where e.organization_id=v_org and e.claim_id=v_claim
       and e.measure_kind='verified_purchase' and e.original_event_id is null;
   end if;
   response:=public.confirm_purchase_invoice_v1(jsonb_build_object('command',c,'sourceHash',r.source_hash,'expectedFilePath',r.source_path));
  elsif v_action='reject' and exists(select 1 from public.invoices where id=v_id and organization_id=v_org) then
   perform public.confirm_purchase_invoice_v1(jsonb_build_object('command',jsonb_build_object('version','purchase-confirmation-v1','invoiceId',v_id,'action','reject'),
     'sourceHash',r.source_hash,'expectedFilePath',r.source_path));
  end if;
  update public.invoice_capture_reviews set
    document=case when v_action='reject' then document else p_input->'document' end,
    choices=case when v_action='reject' then choices else p_input->'choices' end,
    checked_source=case when v_action='reject' then checked_source else (p_input->>'checkedSource')::boolean end,
    state=case when v_action='reject' then 'rejected' when v_action='confirm' then response->>'state' else 'pending' end,
    result=case when v_action='confirm' then response else null end,revision=revision+1,updated_at=now()
    where id=v_id returning * into r;
 end if;
 response:=public.invoice_capture_json_v1(r);
 insert into public.invoice_capture_write_receipts values(v_id,v_request,v_hash,response);
 return response;
end $$;
revoke all on function public.write_invoice_capture_v1(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.write_invoice_capture_v1(jsonb) to authenticated;

create function public.load_invoice_capture_v1(p_id uuid default null,p_after uuid default null,p_query text default '',p_products uuid[] default '{}') returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare r public.invoice_capture_reviews%rowtype; v_org uuid:=public.current_organization_id(); v_rows jsonb; v_next uuid; v_matches jsonb; v_products jsonb; v_more boolean;
begin
 perform public.invoice_capture_assert_access_v1();
 if length(p_query)>100 or cardinality(p_products)>1000 then raise exception using errcode='22023',message='invalid: Search is too long'; end if;
 if p_id is null then
  select jsonb_agg(jsonb_build_object('id',id,'state',state,'supplier',document->'vendor_name','date',document->'invoice_date',
   'gross',document#>'{amounts,gross}','currency',document->'currency','updatedAt',updated_at) order by id) into v_rows
   from (select * from public.invoice_capture_reviews where organization_id=v_org and (p_after is null or id>p_after) order by id limit 51) q;
  if jsonb_array_length(v_rows)>50 then v_next:=(v_rows->49->>'id')::uuid; v_rows:=v_rows-50; end if;
  return jsonb_build_object('reviews',coalesce(v_rows,'[]'),'next',v_next);
 end if;
 select * into r from public.invoice_capture_reviews where id=p_id and organization_id=v_org;
 if not found then raise exception using errcode='42501',message='forbidden: Review unavailable'; end if;
 select receipt into r.result from public.invoice_purchase_reviews where invoice_id=r.id and organization_id=v_org and state in ('confirmed','linked','rejected');
 if found then r.state:=r.result->>'state';
 else select result into r.result from public.invoice_capture_reviews where id=r.id; end if;
 with exact_matches as (
  select l->>'id' line_id,m.*,i.id item_id,i.display_name as name,i.unit,i.category,i.room_id from jsonb_array_elements(r.document->'lines') l
  join public.verified_supplier_product_mappings m on m.organization_id=v_org
   and lower(btrim(m.supplier))=lower(btrim(r.document->>'vendor_name')) and m.listing_id=l#>>'{product,sku}'
   and m.variant=l#>>'{product,variant}' and m.listing_unit=l->>'unit'
  join public.inventory_items i on i.organization_id=v_org and i.canonical_item_id=m.canonical_item_id
   and i.unit=m.tracking_unit and i.removed_at is null
 ) select coalesce(jsonb_agg(jsonb_build_object('lineId',m.line_id,'evidenceId',m.evidence_id,
  'numerator',m.conversion_numerator::text,'denominator',m.conversion_denominator::text,
  'supplier',m.supplier,'sku',m.listing_id,'variant',m.variant,'listingUnit',m.listing_unit,
  'product',jsonb_build_object('id',m.item_id,'canonicalItemId',m.canonical_item_id,'name',m.name,'unit',m.unit,
    'category',m.category,'room',coalesce(room.name,'Unassigned'))) order by m.line_id,m.id,m.item_id),'[]') into v_matches
  from exact_matches m left join public.rooms room on room.id=m.room_id and room.organization_id=v_org;
 with found as (
  select i.*,coalesce(room.name,'Unassigned') room_name from public.inventory_items i
   left join public.rooms room on room.id=i.room_id and room.organization_id=v_org
   where i.organization_id=v_org and i.removed_at is null and i.canonical_item_id is not null and nullif(i.unit,'') is not null
    and (p_query='' or strpos(lower(i.display_name),lower(p_query))>0) order by i.display_name,i.id limit 51
 ), selected as (
  select i.*,coalesce(room.name,'Unassigned') room_name from public.inventory_items i
   left join public.rooms room on room.id=i.room_id and room.organization_id=v_org
   where i.organization_id=v_org and i.removed_at is null and i.canonical_item_id is not null and nullif(i.unit,'') is not null
    and (i.id=any(p_products) or i.id::text in (select c->>'inventoryItemId' from jsonb_array_elements(r.choices) c)
     or i.id::text in (select m#>>'{product,id}' from jsonb_array_elements(v_matches) m))
 ), all_products as (select * from (select * from found limit 50) f union select * from selected)
 select (select count(*)>50 from found),coalesce(jsonb_agg(jsonb_build_object('id',id,'canonicalItemId',canonical_item_id,
  'name',display_name,'unit',unit,'category',category,'room',room_name) order by display_name,id),'[]') into v_more,v_products from all_products;
 return jsonb_build_object('draft',public.invoice_capture_json_v1(r),'mappings',v_matches,'products',v_products,'moreProducts',v_more);
end $$;
revoke all on function public.load_invoice_capture_v1(uuid,uuid,text,uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.load_invoice_capture_v1(uuid,uuid,text,uuid[]) to authenticated;

-- The legacy invoice list is a receiving surface (including installed clients).
-- P06's financial-only references are read through the guarded capture reader.
create function public.invoice_capture_legacy_visible_v1(p_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select not exists(select 1 from public.invoice_capture_reviews where id=p_id and organization_id=public.current_organization_id())
$$;
revoke all on function public.invoice_capture_legacy_visible_v1(uuid) from public, anon, authenticated, service_role;
grant execute on function public.invoice_capture_legacy_visible_v1(uuid) to authenticated;
create policy invoice_capture_separate_receiving on public.invoices as restrictive for select to authenticated
 using(public.invoice_capture_legacy_visible_v1(id));

create function public.invoice_capture_source_allowed_v1(p_path text) returns boolean
language sql stable security definer set search_path='' as $$
 select not exists(select 1 from public.invoice_capture_reviews where source_path=p_path and organization_id=public.current_organization_id())
  or (public.is_owner_or_manager() and public.role_has_capability(auth.uid(),'invoice.confirm'))
$$;
revoke all on function public.invoice_capture_source_allowed_v1(text) from public, anon, authenticated, service_role;
grant execute on function public.invoice_capture_source_allowed_v1(text) to authenticated;
create index invoice_capture_source_path_idx on public.invoice_capture_reviews(organization_id,source_path);
-- The shared upload reader uses service-role Storage access for legacy/guest
-- uploads. Reveal only whether that already tenant-checked path needs the
-- authenticated predicate above; never grant it access to draft contents.
create function public.invoice_capture_source_protected_v1(p_org uuid,p_path text) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.invoice_capture_reviews where organization_id=p_org and source_path=p_path)
$$;
revoke all on function public.invoice_capture_source_protected_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.invoice_capture_source_protected_v1(uuid,text) to service_role;
create policy invoice_capture_private_source on storage.objects as restrictive for all to authenticated
 using(bucket_id<>'invoices' or public.invoice_capture_source_allowed_v1(name))
 with check(bucket_id<>'invoices' or public.invoice_capture_source_allowed_v1(name));
commit;

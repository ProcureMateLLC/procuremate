-- PM-680/663: nonfinancial review decisions complete the same durable source receipt.
-- Keep current source rights, gap/lease state and all private grants intact.
begin;
create or replace function public.source_invoice_review_guard_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare p public.source_document_parts; c public.source_connections;
begin
 select * into p from public.source_document_parts where review_id=old.id;
 if not found then return new; end if;
 perform public.invoice_capture_assert_access_v1();
 select * into strict c from public.source_connections where id=p.connection_id for update;
 if not c.own_analytics or c.organization_id<>public.current_organization_id()
  or c.status not in ('active','paused','needs_reauth')
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
   where u.id=c.operator_id and u.organization_id=c.organization_id and u.removed_at is null and o.deleted_at is null and u.role in ('owner','manager')) then
  raise exception 'forbidden: Current source rights required' using errcode='42501'; end if;
 if new.state in ('confirmed','linked','rejected') then
  -- A shipment link or rejection has no financial invoice. Either actual decision
  -- store may satisfy another referenced review; the current row is still OLD here.
  update public.source_intake i set receipt=jsonb_set(receipt,'{decisions}',coalesce(receipt->'decisions','{}')||jsonb_build_object(new.id::text,new.state)),
   state=case when i.state='review' and coalesce(jsonb_array_length(receipt->'gaps'),0)=0 and not exists(
    select 1 from jsonb_array_elements_text(i.receipt->'reviews') as refs(review_id)
    where refs.review_id<>new.id::text
     and not exists(select 1 from public.invoice_capture_reviews r where r.id=refs.review_id::uuid and r.organization_id=c.organization_id and r.state in ('confirmed','linked','rejected'))
     and not exists(select 1 from public.invoice_purchase_reviews r where r.invoice_id=refs.review_id::uuid and r.organization_id=c.organization_id and r.state in ('confirmed','linked','rejected')))
    then 'complete' else i.state end
   where connection_id=c.id and receipt->'reviews' ? new.id::text;
 end if;
 return new;
end $$;

create or replace function public.source_invoice_decision_guard_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare path text; p public.source_document_parts; c public.source_connections;
begin
 select file_url into path from public.invoices where id=new.invoice_id;
 if path not like 'org/%/source/%' or path is null then return new; end if;
 perform public.invoice_capture_assert_access_v1();
 select * into p from public.source_document_parts where source_path=path and review_id=new.invoice_id;
 if not found then raise exception 'forbidden: Source review identity required' using errcode='42501'; end if;
 select * into strict c from public.source_connections where id=p.connection_id for update;
 if not c.own_analytics or c.organization_id<>public.current_organization_id() or c.status not in ('active','paused','needs_reauth')
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
   where u.id=c.operator_id and u.organization_id=c.organization_id and u.removed_at is null and o.deleted_at is null and u.role in ('owner','manager')) then
  raise exception 'forbidden: Current source rights required' using errcode='42501'; end if;
 update public.source_intake i set receipt=jsonb_set(receipt,'{decisions}',coalesce(receipt->'decisions','{}')||jsonb_build_object(new.invoice_id::text,new.state)),
  state=case when i.state='review' and coalesce(jsonb_array_length(receipt->'gaps'),0)=0 and new.state in ('confirmed','linked','rejected') and not exists(
   select 1 from jsonb_array_elements_text(i.receipt->'reviews') as refs(review_id)
   where refs.review_id<>new.invoice_id::text
    and not exists(select 1 from public.invoice_capture_reviews r where r.id=refs.review_id::uuid and r.organization_id=c.organization_id and r.state in ('confirmed','linked','rejected'))
    and not exists(select 1 from public.invoice_purchase_reviews r where r.invoice_id=refs.review_id::uuid and r.organization_id=c.organization_id and r.state in ('confirmed','linked','rejected')))
   then 'complete' else i.state end
  where connection_id=c.id and receipt->'reviews' ? new.invoice_id::text;
 return new;
end $$;
commit;

-- Approved PM-511 delivery exception record and atomic receiving transaction.
-- A single transaction records unusable/missing goods, stocks only usable units,
-- reconciles the selected order using existing RPCs, and completes its retry receipt.
create table public.delivery_exceptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  recommendation_id uuid not null references public.recommendations(id),
  claim_id uuid not null unique references public.mobile_write_commits(id),
  kind text not null check (kind in ('partial', 'wrong_item', 'damaged')),
  expected_quantity integer not null check (expected_quantity >= 0),
  usable_quantity integer not null check (usable_quantity >= 0),
  rejected_quantity integer not null check (rejected_quantity >= 0),
  notes text not null default '' check (length(notes) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolution_note text check (length(resolution_note) <= 2000),
  check (kind <> 'wrong_item' or usable_quantity = 0),
  check (kind <> 'partial' or (usable_quantity < expected_quantity and rejected_quantity = 0)),
  check (kind = 'partial' or rejected_quantity > 0)
);
create index delivery_exceptions_org_open_idx on public.delivery_exceptions (organization_id, created_at desc) where resolved_at is null;
alter table public.delivery_exceptions enable row level security;
create policy delivery_exceptions_read_org on public.delivery_exceptions for select to authenticated
  using (organization_id = public.current_organization_id());
revoke all on public.delivery_exceptions from anon, authenticated;
grant select on public.delivery_exceptions to authenticated;

create or replace function public.receive_delivery_exception(
  p_recommendation uuid, p_kind text, p_usable_quantity integer,
  p_rejected_quantity integer, p_notes text, p_request_id text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_claim uuid; v_exception uuid; v_item inventory_items%rowtype;
  v_rec recommendations%rowtype; v_target uuid; v_expected integer;
  v_receipt jsonb; v_reconcile reconcile_status_t;
begin
  if auth.uid() is null or v_org is null or role_has_capability(auth.uid(), 'recommendation.lifecycle') is not true
    or role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: cannot receive deliveries';
  end if;
  if p_kind is null or p_kind not in ('partial', 'wrong_item', 'damaged')
    or p_usable_quantity is null or p_usable_quantity < 0
    or p_rejected_quantity is null or p_rejected_quantity < 0
    or p_usable_quantity > 100000 or p_rejected_quantity > 100000
    or length(coalesce(p_notes, '')) > 2000 then
    raise exception 'invalid: check the delivery quantities and note';
  end if;
  v_claim := mobile_write_claim('receiving_check_in', p_request_id);
  if v_claim is null then
    v_receipt := mobile_write_receipt('receiving_check_in', p_request_id);
    if v_receipt->>'recommendation_id' is distinct from p_recommendation::text
      or v_receipt->>'kind' is distinct from p_kind
      or (v_receipt->>'usable_quantity')::integer is distinct from p_usable_quantity
      or (v_receipt->>'rejected_quantity')::integer is distinct from p_rejected_quantity
      or v_receipt->>'notes' is distinct from coalesce(p_notes, '') then
      raise exception 'conflict: request belongs to a different delivery';
    end if;
    return v_receipt;
  end if;
  select * into v_rec from recommendations where id = p_recommendation
    and organization_id = v_org and status = 'awaiting_receipt' for update;
  if not found then raise exception 'conflict: delivery is no longer awaiting receipt'; end if;
  select * into v_item from inventory_items where id = v_rec.inventory_item_id
    and organization_id = v_org and removed_at is null for update;
  if not found then raise exception 'not found: delivery item'; end if;
  v_expected := coalesce(v_rec.expected_qty, p_usable_quantity + p_rejected_quantity);
  if (p_kind = 'wrong_item' and p_usable_quantity <> 0)
    or (p_kind = 'partial' and (p_usable_quantity >= v_expected or p_rejected_quantity <> 0))
    or (p_kind <> 'partial' and p_rejected_quantity = 0) then
    raise exception 'invalid: quantities do not match this delivery problem';
  end if;
  insert into delivery_exceptions (organization_id, recommendation_id, claim_id, kind,
    expected_quantity, usable_quantity, rejected_quantity, notes, created_by)
  values (v_org, p_recommendation, v_claim, p_kind, v_expected,
    p_usable_quantity, p_rejected_quantity, coalesce(p_notes, ''), auth.uid()) returning id into v_exception;
  if p_usable_quantity > 0 then
    v_target := v_item.id;
    if v_item.canonical_item_id is not null then
      v_target := create_inventory_item(p_canonical_item_id => v_item.canonical_item_id,
        p_display_name => v_item.display_name, p_initial_quantity => 0,
        p_source => 'vendor_delivery'::inventory_change_source_t, p_zone_id => v_item.zone_id);
    end if;
    perform apply_inventory_change_v2(p_item => v_target, p_delta => p_usable_quantity,
      p_source => 'vendor_delivery'::inventory_change_source_t,
      p_resolution_proof => '{"kind":"user_confirmed","ref_id":null}'::jsonb);
  end if;
  v_reconcile := case when p_usable_quantity = v_expected then 'match'::reconcile_status_t
    when p_usable_quantity < v_expected then 'short'::reconcile_status_t else 'over'::reconcile_status_t end;
  perform rec_receive(p_rec => p_recommendation, p_received_qty => p_usable_quantity,
    p_invoice => null, p_reconcile_status => v_reconcile, p_expected_qty => v_expected);
  v_receipt := jsonb_build_object('exception_id', v_exception, 'recommendation_id', p_recommendation,
    'kind', p_kind, 'usable_quantity', p_usable_quantity, 'rejected_quantity', p_rejected_quantity,
    'notes', coalesce(p_notes, ''));
  perform mobile_write_complete(v_claim, v_receipt);
  return v_receipt;
end $$;
revoke all on function public.receive_delivery_exception(uuid,text,integer,integer,text,text) from public, anon;
grant execute on function public.receive_delivery_exception(uuid,text,integer,integer,text,text) to authenticated;

-- Resolving an issue records the supplier follow-up. It never changes stock.
create or replace function public.resolve_delivery_exception(p_exception uuid, p_note text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or current_organization_id() is null or role_has_capability(auth.uid(), 'recommendation.lifecycle') is not true then
    raise exception 'forbidden: cannot resolve delivery problems';
  end if;
  if length(trim(coalesce(p_note, ''))) = 0 or length(p_note) > 2000 then
    raise exception 'invalid: describe how the delivery problem was resolved';
  end if;
  update delivery_exceptions set resolved_at = now(), resolution_note = trim(p_note)
    where id = p_exception and organization_id = current_organization_id() and resolved_at is null;
  if not found and not exists (select 1 from delivery_exceptions where id = p_exception
    and organization_id = current_organization_id() and resolved_at is not null) then
    raise exception 'not found: delivery problem';
  end if;
end $$;
revoke all on function public.resolve_delivery_exception(uuid,text) from public, anon;
grant execute on function public.resolve_delivery_exception(uuid,text) to authenticated;

-- Regular matched receiving and exception receiving lock the same recommendation
-- before any stock changes. The awaiting -> received transition is the retry gate;
-- no second ledger is needed for this conditional state transition.
create or replace function public.receive_matched_delivery(
  p_rec uuid, p_quantity integer, p_item uuid, p_canonical uuid,
  p_name text, p_zone uuid, p_stage_receiving boolean, p_proof jsonb,
  p_invoice uuid, p_expected_qty integer, p_reconcile_status reconcile_status_t
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
  v_rec recommendations%rowtype;
  v_item inventory_items%rowtype;
  v_target uuid;
begin
  if auth.uid() is null or v_org is null
    or role_has_capability(auth.uid(), 'recommendation.lifecycle') is not true
    or role_has_capability(auth.uid(), 'inventory.adjust') is not true then
    raise exception 'forbidden: cannot receive deliveries';
  end if;
  if p_quantity is null or p_quantity <= 0 or p_stage_receiving is null then
    raise exception 'invalid: check the delivery quantity';
  end if;
  select * into v_rec from recommendations where id=p_rec
    and organization_id=v_org and status='awaiting_receipt' for update;
  if not found then raise exception 'conflict: selected delivery is no longer awaiting receipt'; end if;
  if p_expected_qty is distinct from coalesce(v_rec.expected_qty,p_quantity) then
    raise exception 'conflict: expected delivery quantity changed; refresh and try again';
  end if;
  -- The caller supplies the shared reconcileReceipt result. Validate its sign at
  -- the database boundary so direct RPC callers cannot suppress a discrepancy.
  if p_reconcile_status is null or p_reconcile_status='pending'
    or (p_reconcile_status='match' and p_quantity<>p_expected_qty)
    or (p_reconcile_status='short' and p_quantity>=p_expected_qty)
    or (p_reconcile_status='over' and p_quantity<=p_expected_qty) then
    raise exception 'invalid: delivery reconciliation does not match quantity';
  end if;
  if p_invoice is not null and not exists (select 1 from invoices where id=p_invoice and organization_id=v_org) then
    raise exception 'forbidden: invoice not found in org';
  end if;
  if p_item is not null then
    if v_rec.inventory_item_id is distinct from p_item then
      raise exception 'invalid: selected delivery does not match this inventory item';
    end if;
    select * into v_item from inventory_items where id=p_item and organization_id=v_org
      and removed_at is null for update;
    if not found then raise exception 'not found: delivery item'; end if;
    v_target := v_item.id;
    if p_stage_receiving and v_item.canonical_item_id is not null then
      v_target := create_inventory_item(v_item.canonical_item_id,v_item.display_name,0,
        'vendor_delivery'::inventory_change_source_t,v_item.zone_id);
    end if;
  else
    if p_canonical is null
      or (v_rec.inventory_item_id is not null and v_rec.canonical_item_id is null)
      or (v_rec.canonical_item_id is not null and v_rec.canonical_item_id<>p_canonical) then
      raise exception 'invalid: selected delivery does not match this product';
    end if;
    if p_zone is not null and not exists (select 1 from zones where id=p_zone and organization_id=v_org) then
      raise exception 'forbidden: zone not found in org';
    end if;
    v_target := create_inventory_item(p_canonical,p_name,0,'vendor_delivery'::inventory_change_source_t,p_zone);
  end if;
  perform apply_inventory_change_v2(v_target,p_quantity,'vendor_delivery'::inventory_change_source_t,p_proof);
  perform rec_receive(p_rec,p_quantity,p_invoice,p_reconcile_status,p_expected_qty);
  return v_target;
end $$;
revoke all on function public.receive_matched_delivery(uuid,integer,uuid,uuid,text,uuid,boolean,jsonb,uuid,integer,reconcile_status_t) from public, anon;
grant execute on function public.receive_matched_delivery(uuid,integer,uuid,uuid,text,uuid,boolean,jsonb,uuid,integer,reconcile_status_t) to authenticated;

notify pgrst, 'reload schema';

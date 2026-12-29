-- PM656: enforce known supplier consistency at the existing cash allocation boundary.
-- Unallocated cash and unknown source attribution retain their existing semantics.
begin;
create or replace function public.purchase_allocate_fact_v1(p_source uuid, p_target uuid, p_evidence uuid, p_amount text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  s public.spend_events%rowtype; t public.spend_events%rowtype;
  v_amount numeric; v_used numeric; v_limit numeric; v_id uuid := gen_random_uuid();
begin
  if p_amount is null or p_amount !~ '^-?[1-9][0-9]{0,37}$' then
    raise exception using errcode='22023', message='invalid: A nonzero exact allocation is required';
  end if;
  v_amount := p_amount::numeric;
  select * into s from public.spend_events where id=p_source and organization_id=v_org and verification_state='verified';
  select * into t from public.spend_events where id=p_target and organization_id=v_org and verification_state='verified';
  if s.id is null or t.id is null then
    raise exception using errcode='42501', message='forbidden: Financial reference unavailable';
  end if;
  if s.currency <> t.currency or s.currency_exponent <> t.currency_exponent
    or t.original_event_id is not null
    or not ((s.measure_kind='verified_purchase' and t.measure_kind='order_commitment' and s.amount_basis=t.amount_basis)
      or (s.measure_kind in ('cash_settlement','cash_refund') and t.measure_kind='verified_purchase' and t.amount_basis='gross'))
    or v_amount*s.amount_minor <= 0 then
    raise exception using errcode='22023', message='invalid: Incompatible financial allocation';
  end if;
  if t.measure_kind='order_commitment' then
    if nullif(btrim(s.vendor_name),'') is null or nullif(btrim(t.vendor_name),'') is null
      or lower(regexp_replace(btrim(s.vendor_name),'\s+',' ','g')) <>
         lower(regexp_replace(btrim(t.vendor_name),'\s+',' ','g')) then
      raise exception 'invalid: Order allocation supplier must match' using errcode='22023';
    end if;
    if (s.inventory_item_id is not null or t.inventory_item_id is not null) and
      (s.inventory_item_id is null or t.inventory_item_id is null or nullif(s.tracking_unit,'') is null
       or s.tracking_unit is distinct from t.tracking_unit or not exists(
         select 1 from public.inventory_items si join public.inventory_items ti
          on ti.organization_id=si.organization_id and ti.canonical_item_id=si.canonical_item_id
          where si.organization_id=v_org and si.id=s.inventory_item_id and ti.id=t.inventory_item_id
           and si.canonical_item_id is not null)) then
      raise exception 'invalid: Order allocation exact product and unit must match' using errcode='22023';
    end if;
  end if;
  if t.measure_kind='verified_purchase' and nullif(btrim(s.vendor_name),'') is not null
    and nullif(btrim(t.vendor_name),'') is not null
    and lower(regexp_replace(btrim(s.vendor_name),'\s+',' ','g')) <>
        lower(regexp_replace(btrim(t.vendor_name),'\s+',' ','g')) then
    raise exception 'invalid: Financial allocation supplier must match' using errcode='22023';
  end if;
  select coalesce(sum(amount_minor),0) into v_used from public.spend_evidence_allocations
    where organization_id=v_org and spend_event_id=s.id and allocation_basis='financial_fact';
  if abs(v_used+v_amount)>abs(s.amount_minor) then
    raise exception using errcode='22023', message='invalid: Allocation exceeds source amount';
  end if;
  if v_amount<0 then
    select coalesce(sum(a.amount_minor),0) into v_limit from public.spend_evidence_allocations a
      join public.spend_events f on f.id=a.spend_event_id and f.organization_id=a.organization_id
      where a.organization_id=v_org and a.related_event_id=t.id and a.allocation_basis='financial_fact'
        and (f.id=s.original_event_id or (f.amount_minor<0 and f.original_event_id=s.original_event_id));
    if v_limit+v_amount<0 then
      raise exception using errcode='22023', message=case when s.measure_kind in ('cash_settlement','cash_refund')
        then 'invalid: Refund exceeds allocated original payment' else 'invalid: Reversal exceeds original purchase allocation' end;
    end if;
  end if;
  if t.measure_kind='order_commitment' then
    with recursive family as (
      select id, amount_minor from public.spend_events where id=t.id and organization_id=v_org
      union all select e.id,e.amount_minor from public.spend_events e join family f on e.original_event_id=f.id
        where e.organization_id=v_org and e.measure_kind='order_commitment'
    ) select sum(amount_minor) into v_limit from family;
  else v_limit := t.amount_minor;
  end if;
  select coalesce(sum(amount_minor),0) into v_used from public.spend_evidence_allocations
    where organization_id=v_org and related_event_id=t.id and allocation_basis='financial_fact';
  if v_used+v_amount<0 or v_used+v_amount>v_limit then
    raise exception using errcode='22023', message='invalid: Allocation exceeds remaining target amount';
  end if;
  insert into public.spend_evidence_allocations(id, organization_id, spend_event_id, related_event_id,
    evidence_id, amount_minor, allocation_basis) values(v_id,v_org,s.id,t.id,p_evidence,v_amount,'financial_fact');
  return v_id;
end $$;
revoke all on function public.purchase_allocate_fact_v1(uuid,uuid,uuid,text) from public, anon, authenticated, service_role;

commit;

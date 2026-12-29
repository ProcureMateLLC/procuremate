-- PM-658: historical classification receipts, not another financial ledger or worker.
-- Unproven legacy rows require P05 confirmation; scanning cannot supply that authority.
begin;

create table public.purchase_history_runs (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  id uuid not null,
  version text not null default 'purchase-history-v1' check (version='purchase-history-v1'),
  started_by uuid not null references public.users(id),
  started_at timestamptz not null default now(),
  receipt jsonb not null,
  primary key (organization_id,id)
);
create table public.purchase_history_entries (
  organization_id uuid not null,
  run_id uuid not null,
  source_key text collate "C" not null,
  fingerprint text not null check (fingerprint ~ '^[a-f0-9]{64}$'),
  snapshot jsonb not null,
  result jsonb,
  processed_at timestamptz,
  primary key (organization_id,run_id,source_key),
  foreign key (organization_id,run_id) references public.purchase_history_runs(organization_id,id) on delete cascade,
  check ((result is null)=(processed_at is null))
);
create index purchase_history_pending_idx on public.purchase_history_entries(organization_id,run_id,source_key) where processed_at is null;
create table public.purchase_history_batches (
  organization_id uuid not null,
  run_id uuid not null,
  id uuid not null,
  batch_size integer not null check (batch_size between 1 and 100),
  receipt jsonb not null,
  processed_at timestamptz not null default now(),
  primary key (organization_id,run_id,id),
  foreign key (organization_id,run_id) references public.purchase_history_runs(organization_id,id) on delete cascade
);
do $$ declare t text; begin
  foreach t in array array['purchase_history_runs','purchase_history_entries','purchase_history_batches'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role',t);
    execute format('grant select on public.%I to authenticated',t);
    execute format('create policy history_private_read on public.%I for select to authenticated using
      (organization_id=public.current_organization_id() and public.is_owner_or_manager()
       and public.role_has_capability(auth.uid(),''invoice.confirm''))',t);
  end loop;
end $$;

create function public.purchase_history_assert_access_v1() returns void
language plpgsql stable security invoker set search_path='' as $$
begin
  if auth.uid() is null or public.current_organization_id() is null
    or not public.is_owner_or_manager() or not public.role_has_capability(auth.uid(),'invoice.confirm') then
    raise exception using errcode='42501',message='Purchase history permission required';
  end if;
end $$;
revoke all on function public.purchase_history_assert_access_v1() from public,anon,authenticated,service_role;

-- Original numeric fields become text BEFORE crossing a JSON/JavaScript boundary.
-- The fingerprint includes underlying source data but the report never copies the
-- document payload, shipping address, token, or untrusted parsed instructions.
create function public.purchase_history_sources_v1()
returns table(source_key text,fingerprint text,value jsonb)
language sql stable security invoker set search_path='' as $$
 with sources as (
  select 'invoice:'||i.id::text k, to_jsonb(i)::text||coalesce(to_jsonb(r)::text,'') raw,
   jsonb_build_object('sourceType','invoice','sourceId',i.id,'recordedAt',i.created_at,
    'classification',case when r.state in ('confirmed','linked') and jsonb_array_length(links.ids)>0
      and i.file_url is not distinct from r.review_input->>'expectedFilePath' then 'evidence_only'
      when r.state='rejected' then 'rejected' else 'needs_review' end,
    'reason',case when r.state in ('confirmed','linked') and i.file_url is distinct from r.review_input->>'expectedFilePath' then 'confirmed_source_path_changed'
      when r.state in ('confirmed','linked') and jsonb_array_length(links.ids)>0 then 'explicit_purchase_evidence_link'
      when r.state='rejected' then 'financial_review_rejected' else 'financial_confirmation_required' end,
    'legacy',jsonb_build_object('amount',i.total_amount::text,'currency',null,'basis','document_total',
      'quantity',null,'storedDate',i.invoice_date::text),
    'fact',null,'linkedFactIds',links.ids) v
  from public.invoices i left join public.invoice_purchase_reviews r
    on r.invoice_id=i.id and r.organization_id=i.organization_id
  cross join lateral (select coalesce(jsonb_agg(distinct a.spend_event_id order by a.spend_event_id),'[]'::jsonb) ids
    from public.purchase_evidence e join public.spend_evidence_allocations a
      on a.evidence_id=e.id and a.organization_id=e.organization_id
    where e.invoice_id=i.id and e.organization_id=i.organization_id) links
  where i.organization_id=public.current_organization_id()
  union all
  select 'order:'||o.id::text,to_jsonb(o)::text||coalesce(lines.raw,''),
   jsonb_build_object('sourceType','order','sourceId',o.id,'recordedAt',o.placed_at,
    -- A linked line does not verify the whole order's currency, total or other lines.
    'classification','needs_review','reason','order_currency_and_commitment_unverified',
    'legacy',jsonb_build_object('amount',coalesce(o.total_cents,o.max_price_cents)::text,'currency',null,
      'basis',case when o.total_cents is null then 'maximum_order_exposure' else 'order_total_minor_unknown_currency' end,
      'quantity',null,'storedDate',o.placed_at::text),
    'fact',null,'linkedFactIds',links.ids)
  from public.retailer_orders o
  cross join lateral (select string_agg(to_jsonb(l)::text,'' order by l.id) raw from public.retailer_order_lines l where l.retailer_order_id=o.id) lines
  cross join lateral (select coalesce(jsonb_agg(distinct a.spend_event_id order by a.spend_event_id),'[]'::jsonb) ids
    from public.retailer_order_lines l join public.spend_evidence_allocations a on a.order_line_id=l.id
    where l.retailer_order_id=o.id and a.organization_id=o.organization_id) links
  where o.organization_id=public.current_organization_id()
  union all
  select 'spend_event:'||s.id::text,to_jsonb(s)::text,
   jsonb_build_object('sourceType','spend_event','sourceId',s.id,'recordedAt',s.created_at,
    'classification',case when s.verification_state='verified' then
      case when coalesce(e.eligible,false) then 'verified_fact' else 'excluded' end else 'unverified_intent' end,
    'reason',case when s.verification_state='verified' then
      case when coalesce(e.eligible,false) then 'existing_verified_fact' else 'source_analytics_ineligible' end else 'unit_price_is_not_purchase' end,
    'legacy',case when s.verification_state='verified' then null else jsonb_build_object(
      'amount',s.amount::text,'currency',null,'basis','unit_price_only','quantity',s.quantity::text,'storedDate',null) end,
    'fact',case when s.verification_state='verified' then jsonb_build_object('id',s.id,'claimId',s.claim_id,
      'measureKind',s.measure_kind,'amountMinor',s.amount_minor::text,'currency',s.currency,'exponent',s.currency_exponent,
      'amountBasis',s.amount_basis,'businessDate',s.business_date::text,'occurredAt',s.source_occurred_at,
      'quantity',s.exact_quantity,'unit',s.tracking_unit,'originalEventId',s.original_event_id,
      'unallocatedMinor',coalesce(a.unallocated,0)::text,'ownAnalytics',coalesce(e.eligible,false)) else null end,
    'linkedFactIds','[]'::jsonb)
  from public.spend_events s
  cross join lateral (select bool_and(own_analytics) eligible from public.purchase_evidence
    where organization_id=s.organization_id and claim_id=s.claim_id) e
  cross join lateral (select sum(amount_minor) unallocated from public.spend_evidence_allocations
    where organization_id=s.organization_id and spend_event_id=s.id and allocation_basis='unallocated') a
  where s.organization_id=public.current_organization_id()
 )
 select k,encode(extensions.digest(raw||v::text,'sha256'),'hex'),v||jsonb_build_object('key',k)
 from sources
$$;
revoke all on function public.purchase_history_sources_v1() from public,anon,authenticated,service_role;

create function public.start_purchase_history_v1(p_run uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); v_receipt jsonb; v_count bigint; v_at timestamptz:=statement_timestamp();
begin
 perform public.purchase_history_assert_access_v1();
 if p_run is null then raise exception using errcode='22023',message='History run id required'; end if;
 perform pg_advisory_xact_lock(hashtextextended(v_org::text||':history:'||p_run::text,0));
 select receipt into v_receipt from public.purchase_history_runs where organization_id=v_org and id=p_run;
 if found then return v_receipt; end if;
 v_at:=clock_timestamp();
 insert into public.purchase_history_runs(organization_id,id,started_by,started_at,receipt)
  values(v_org,p_run,auth.uid(),v_at,'{}');
 -- One statement snapshot fixes membership and all original source versions.
 insert into public.purchase_history_entries(organization_id,run_id,source_key,fingerprint,snapshot)
  select v_org,p_run,source_key,fingerprint,value from public.purchase_history_sources_v1();
 get diagnostics v_count=row_count;
 v_receipt:=jsonb_build_object('version','purchase-history-v1','runId',p_run,'asOf',v_at,'sourceCount',v_count);
 update public.purchase_history_runs set receipt=v_receipt where organization_id=v_org and id=p_run;
 return v_receipt;
end $$;
revoke all on function public.start_purchase_history_v1(uuid) from public,anon,authenticated,service_role;
grant execute on function public.start_purchase_history_v1(uuid) to authenticated;

create function public.process_purchase_history_v1(p_run uuid,p_batch uuid,p_limit integer default 100) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); v_previous public.purchase_history_batches%rowtype;
 v_keys jsonb; v_count bigint; v_remaining bigint; v_receipt jsonb;
begin
 perform public.purchase_history_assert_access_v1();
 if p_batch is null or p_run is null or p_limit is null or p_limit<1 or p_limit>100 then
  raise exception using errcode='22023',message='History batch id and size between 1 and 100 required'; end if;
 perform 1 from public.purchase_history_runs where organization_id=v_org and id=p_run for update;
 if not found then raise exception using errcode='P0002',message='History run unavailable'; end if;
 select * into v_previous from public.purchase_history_batches where organization_id=v_org and run_id=p_run and id=p_batch;
 if found then
  if v_previous.batch_size<>p_limit then raise exception using errcode='23505',message='History batch parameters changed'; end if;
  return v_previous.receipt;
 end if;
 with pending as materialized (
  select source_key from public.purchase_history_entries where organization_id=v_org and run_id=p_run and processed_at is null
  order by source_key limit p_limit
 ), current_sources as materialized (
  select s.* from public.purchase_history_sources_v1() s join pending p using(source_key)
 ), changed as (
  update public.purchase_history_entries e set processed_at=statement_timestamp(),result=
   case when s.fingerprint=e.fingerprint then e.snapshot else e.snapshot||jsonb_build_object(
    'classification','source_changed','reason',case when s.source_key is null then 'source_removed_after_snapshot' else 'source_changed_after_snapshot' end) end
  from pending p left join current_sources s using(source_key)
  where e.organization_id=v_org and e.run_id=p_run and e.source_key=p.source_key
  returning e.source_key
 ) select count(*),coalesce(jsonb_agg(source_key order by source_key),'[]'::jsonb) into v_count,v_keys from changed;
 select count(*) into v_remaining from public.purchase_history_entries where organization_id=v_org and run_id=p_run and processed_at is null;
 v_receipt:=jsonb_build_object('version','purchase-history-v1','runId',p_run,'batchId',p_batch,
  'processedCount',v_count,'remainingCount',v_remaining,'complete',v_remaining=0,'processedKeys',v_keys);
 insert into public.purchase_history_batches(organization_id,run_id,id,batch_size,receipt) values(v_org,p_run,p_batch,p_limit,v_receipt);
 return v_receipt;
end $$;
revoke all on function public.process_purchase_history_v1(uuid,uuid,integer) from public,anon,authenticated,service_role;
grant execute on function public.process_purchase_history_v1(uuid,uuid,integer) to authenticated;

-- A single STABLE query snapshot supplies both totals and the bounded details.
-- Stored scans are immutable snapshots; preview never writes even a run/receipt.
create function public.load_purchase_history_v1(p_run uuid default null,p_after text default null,p_limit integer default 100) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare v_org uuid:=public.current_organization_id(); v_at timestamptz:=statement_timestamp(); v_result jsonb;
begin
 perform public.purchase_history_assert_access_v1();
 if p_limit is null or p_limit<1 or p_limit>100 then raise exception using errcode='22023',message='History page size must be between 1 and 100'; end if;
 if p_after is not null and p_after !~ '^(invoice|order|spend_event):[a-f0-9-]{36}$' then
  raise exception using errcode='22023',message='Invalid history cursor'; end if;
 if p_run is not null then
  select started_at into v_at from public.purchase_history_runs where organization_id=v_org and id=p_run;
  if not found then raise exception using errcode='P0002',message='History run unavailable'; end if;
 end if;
 with rows as materialized (
  select source_key collate "C" k,value||jsonb_build_object('fingerprint',fingerprint) v from public.purchase_history_sources_v1() where p_run is null
  union all
  select source_key,coalesce(result,snapshot||jsonb_build_object('classification','pending','reason','scan_not_processed'))||jsonb_build_object('fingerprint',fingerprint)
   from public.purchase_history_entries where p_run is not null and organization_id=v_org and run_id=p_run
 ), stats as (
  select count(*) total,count(*) filter(where v->>'classification'='pending') pending,
   count(*) filter(where v->>'classification' in ('needs_review','unverified_intent','rejected','excluded','source_changed')) excluded,
   count(*) filter(where v->>'classification'='evidence_only') evidence,
   count(*) filter(where v->>'classification'<>'evidence_only' and v->'legacy' is distinct from 'null'::jsonb and v#>>'{legacy,currency}' is null) unknown_currency,
   count(*) filter(where v->>'classification'<>'evidence_only' and v->'legacy' is distinct from 'null'::jsonb and v#>>'{legacy,amount}' is null) unknown_amount from rows
 ), money as (
  select v#>>'{fact,currency}' currency,(v#>>'{fact,exponent}')::integer exponent,
   v#>>'{fact,measureKind}' measure,v#>>'{fact,amountBasis}' basis,
   count(*) filter(where v->>'classification'='verified_fact') included_count,
   coalesce(sum((v#>>'{fact,amountMinor}')::numeric) filter(where v->>'classification'='verified_fact'),0)::text included,
   count(*) filter(where v->>'classification'<>'verified_fact') excluded_count,
   coalesce(sum((v#>>'{fact,amountMinor}')::numeric) filter(where v->>'classification'<>'verified_fact'),0)::text excluded,
   count(*) filter(where v->>'classification'='verified_fact' and (v#>>'{fact,unallocatedMinor}')::numeric<>0) unallocated_count,
   coalesce(sum((v#>>'{fact,unallocatedMinor}')::numeric) filter(where v->>'classification'='verified_fact'),0)::text unallocated
  from rows where v->'fact' is distinct from 'null'::jsonb group by 1,2,3,4
 ), page as (select k,v from rows where p_after is null or k>p_after collate "C" order by k limit p_limit+1),
 visible as (select k,v from page order by k limit p_limit)
 select jsonb_build_object('version','purchase-history-v1','contractVersion','restock-v2-binding-2026-10-25-draft.1',
  'runId',p_run,'mode',case when p_run is null then 'dry_run' else 'recorded' end,'asOf',v_at,
  'entries',coalesce((select jsonb_agg(v order by k) from visible),'[]'::jsonb),
  'nextCursor',case when (select count(*) from page)>p_limit then (select max(k) from visible) else null end,
  'summary',jsonb_build_object('complete',pending=0,'totalCount',total,'pendingCount',pending,'excludedCount',excluded,
   'evidenceOnlyCount',evidence,'unknownCurrencyCount',unknown_currency,'unknownAmountCount',unknown_amount,
   'legacyTotalsComparable',false,'amounts',case when pending>0 then null else coalesce((select jsonb_agg(jsonb_build_object(
    'currency',currency,'exponent',exponent,'measureKind',measure,'amountBasis',basis,
    'includedCount',included_count,'includedMinor',included,'excludedCount',excluded_count,'excludedMinor',excluded,
    'unallocatedCount',unallocated_count,'unallocatedMinor',unallocated) order by currency,exponent,measure,basis) from money),'[]'::jsonb) end))
 into v_result from stats;
 return v_result;
end $$;
revoke all on function public.load_purchase_history_v1(uuid,text,integer) from public,anon,authenticated,service_role;
grant execute on function public.load_purchase_history_v1(uuid,text,integer) to authenticated;
commit;

-- Authorized retained-review navigation; no new reporting/financial engine.
create function public.list_purchase_files_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform public.invoice_capture_assert_access_v1();
  return coalesce((select jsonb_agg(row_to_json(r)) from (
    select i.id as "fileId",c.account_key as namespace,i.state,i.received_at as "receivedAt"
    from public.source_intake i join public.source_connections c on c.id=i.connection_id
    where i.organization_id=public.current_organization_id() and c.provider='file' and c.status='active' and c.own_analytics
      and i.payload->>'uploadedBy'=auth.uid()::text
    order by i.received_at desc,i.id limit 50
  ) r),'[]'::jsonb);
end $$;
revoke all on function public.list_purchase_files_v1() from public,anon,authenticated,service_role;
grant execute on function public.list_purchase_files_v1() to authenticated;

create function public.purchase_file_targets_v1(p_file uuid,p_record_id text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_file jsonb; r jsonb;
begin
  v_file:=public.read_purchase_file_v1(p_file);
  select value into r from jsonb_array_elements(v_file#>'{document,records}') where value->>'id'=p_record_id;
  if r is null then raise exception 'forbidden: Retained financial record unavailable' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(row_to_json(e)) from (
    select id as "eventId",measure_kind as kind,business_date as date,vendor_name as supplier,amount_minor::text as "amountMinor",currency,currency_exponent as exponent
    from public.spend_events where organization_id=public.current_organization_id() and verification_state='verified' and original_event_id is null
      and currency=r->>'currency' and currency_exponent=(r->>'exponent')::integer and lower(btrim(vendor_name))=lower(btrim(r->>'supplier'))
      and measure_kind=case when r->>'kind'='refund' then 'cash_settlement' else 'verified_purchase' end
    order by business_date desc,id limit 100
  ) e),'[]'::jsonb);
end $$;
revoke all on function public.purchase_file_targets_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.purchase_file_targets_v1(uuid,text) to authenticated;

-- A removed operator must stop capture, but must not strand a revoke-only grant.
-- Disconnect already revoked source rights and invalidated every capture lease.
create or replace function public.source_assert_worker_v1(p_connection uuid,p_token uuid) returns public.source_connections
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection for update;
  if not found or p_token is null or c.lease_token is distinct from p_token or c.lease_until is null or c.lease_until<=clock_timestamp()
    or c.status not in ('active','revocation_pending') or (c.status='active' and (not c.own_analytics or not exists(
      select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
      and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
      where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager')))) then
    raise exception 'forbidden: Source lease or authorization expired' using errcode='42501';
  end if;
  return c;
end $$;
revoke all on function public.source_assert_worker_v1(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function public.source_worker_lease_v1(p_connection uuid,p_provider text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; v_token uuid:=gen_random_uuid();
begin
  if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
  select * into c from public.source_connections where id=p_connection and provider=p_provider for update;
  if not found or c.status not in ('active','revocation_pending') or (c.status='active' and (not c.own_analytics or not exists(
      select 1 from public.users u join public.role_capabilities rc on rc.role=u.role
      and rc.capability=case when c.purpose='purchasing' then 'invoice.confirm' else 'inventory.adjust' end and rc.granted
      where u.id=c.operator_id and u.organization_id=c.organization_id and u.role in ('owner','manager')))) then
    raise exception 'forbidden: Source unavailable' using errcode='42501';
  end if;
  if c.lease_until>clock_timestamp() then return null; end if;
  update public.source_intake set state='failed',last_error_code='retry_exhausted',lease_token=null,lease_until=null
    where connection_id=c.id and state='processing' and lease_until<=clock_timestamp() and attempts>=5;
  update public.source_connections set lease_token=v_token,lease_until=clock_timestamp()+interval '2 minutes' where id=c.id;
  return jsonb_build_object('connectionId',c.id,'organizationId',c.organization_id,'provider',c.provider,'accountKey',c.account_key,
    'token',v_token,'generation',c.generation,'status',c.status,'checkpoint',c.checkpoint,'checkpointVersion',c.checkpoint_version,'consent',c.consent);
end $$;
revoke all on function public.source_worker_lease_v1(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.source_worker_lease_v1(uuid,text) to service_role;

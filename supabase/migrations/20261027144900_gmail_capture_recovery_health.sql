-- PM-663/680: durable, visible extraction gaps and bounded receipt recovery.
begin;
create or replace function public.gmail_sync_progress_v1(p_connection uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_operator_v1(p_connection);
  if c.provider<>'gmail' then raise exception 'forbidden: Mailbox unavailable' using errcode='42501'; end if;
  return jsonb_build_object('connectionId',c.id,'phase',coalesce(c.checkpoint#>>'{sync,phase}','not_started'),
     'captureGaps',coalesce((select jsonb_agg(g.code order by g.code) from
      (select distinct value as code from public.source_intake i cross join lateral jsonb_array_elements_text(i.receipt->'gaps')
       where i.connection_id=c.id and i.state in ('pending','processing','failed') order by code limit 20) g),'[]'::jsonb),
    'coverageGaps',coalesce(c.checkpoint#>'{sync,gaps}','[]'::jsonb),'lastSuccessAt',c.last_success_at,
    'nextPollAt',case when c.poll_attempts>=5 then null else c.next_poll_at end,'attempts',c.poll_attempts,
    'error',case when c.poll_attempts>=5 and (c.lease_until is null or c.lease_until<=clock_timestamp()) then 'retry_exhausted' else c.last_error_code end,
    'pending',(select count(*) from public.source_intake where connection_id=c.id and state in ('pending','processing')),
    'review',(select count(*) from public.source_intake where connection_id=c.id and state='review'),
    'failed',(select count(*) from public.source_intake where connection_id=c.id and state='failed'));
end $$;
create or replace function public.gmail_finish_capture_v1(p_connection uuid,p_token uuid,p_intake uuid,p_reviews uuid[],p_gaps text[],p_state text) returns void
language plpgsql security definer set search_path='' as $$
declare i public.source_intake;
begin
 i:=public.gmail_assert_claim_v1(p_connection,p_token,p_intake);
 if p_state is null or p_state not in ('review_required','gap','outside_selection','not_candidate','deleted')
  or p_reviews is null or cardinality(p_reviews)>10 or p_gaps is null or cardinality(p_gaps)>20
  or exists(select 1 from unnest(p_gaps) g where g is null or g!~'^[a-z_]{1,100}$')
  or exists(select 1 from unnest(p_reviews) as refs(review_id) where not exists(select 1 from public.source_document_parts p where p.review_id=refs.review_id and p.connection_id=i.connection_id and p.object_id=i.object_id)) then
  raise exception 'invalid: Source capture receipt required' using errcode='22023'; end if;
 update public.source_intake set state=case when p_gaps @> array['extraction_result_unknown'] and i.attempts<5 then 'pending' when cardinality(p_gaps)>0 then 'failed' when exists(
   select 1 from public.invoice_capture_reviews where id=any(p_reviews) and state not in ('confirmed','linked','rejected')) then 'review' else 'complete' end,
  receipt=jsonb_build_object('version','gmail-capture-v1','reviews',p_reviews,'gaps',p_gaps,'state',p_state),
  last_error_code=case when p_gaps @> array['extraction_result_unknown'] then case when i.attempts>=5 then 'retry_exhausted' else 'provider_unavailable' end when cardinality(p_gaps)>0 then 'invalid_source' end,
  retry_at=clock_timestamp()+make_interval(secs=>least(3600,30*(2^i.attempts)::integer)),
  lease_token=null,lease_until=null,completed_at=clock_timestamp() where id=i.id;
end $$;
create or replace function public.source_control_v1(p_connection uuid,p_action text) returns void
language plpgsql security definer set search_path='' as $$
declare c public.source_connections;
begin
  c:=public.source_assert_operator_v1(p_connection);
  if p_action not in ('pause','resume','disconnect','retry') or p_action is null then
    raise exception 'invalid: Source action required' using errcode='22023';
  end if;
  if p_action='resume' and (c.status<>'paused' or not c.own_analytics) then
    raise exception 'conflict: Source authorization required' using errcode='23505';
  end if;
  if p_action='retry' then
    if c.status<>'active' or not c.own_analytics then raise exception 'conflict: Source is inactive' using errcode='23505'; end if;
    update public.source_intake set attempts=case when state='failed' then 0 else attempts end,state='pending',retry_at=clock_timestamp(),last_error_code=null where connection_id=c.id and state in ('failed','pending');
  else
    update public.source_connections set status=case p_action
      when 'pause' then case when status='active' then 'paused' else status end
      when 'resume' then 'active'
      else case when exists(select 1 from public.source_credentials where connection_id=c.id) then 'revocation_pending' else 'disconnected' end end,
      own_analytics=case when p_action='disconnect' then false else own_analytics end,
      own_personalization=case when p_action='disconnect' then false else own_personalization end,
      generation=generation+1,lease_token=null,lease_until=null,updated_at=clock_timestamp() where id=c.id;
  end if;
end $$;
commit;

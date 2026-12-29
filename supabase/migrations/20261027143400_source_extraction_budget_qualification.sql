-- PM-663: disambiguate PL/pgSQL row variables from aggregate aliases.
begin;
create or replace function public.source_extraction_reserve_v1(p_connection uuid,p_token uuid,p_intake uuid,p_part uuid,p_attempt integer,p_model text,p_max_output integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i public.source_intake; p public.source_document_parts; r public.source_extraction_calls; credit record; available bigint; held bigint;
begin
 i:=public.gmail_assert_claim_v1(p_connection,p_token,p_intake);
 if p_attempt is null or p_attempt not between 0 and 3 or p_model is distinct from 'claude-sonnet-4-6' or p_max_output is distinct from 4096 then
  raise exception 'invalid: Unsupported source extraction budget' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended(i.organization_id::text||':source-ai-budget',0));
 select * into p from public.source_document_parts where id=p_part and connection_id=i.connection_id and object_id=i.object_id for update;
 if not found or p.review_id is not null then raise exception 'forbidden: Pending source evidence required' using errcode='42501'; end if;
 select * into r from public.source_extraction_calls where part_id=p.id and attempt=p_attempt;
 if found then
  if r.response is null then raise exception 'conflict: Extraction result is unknown; do not repeat the paid call' using errcode='23505'; end if;
  return jsonb_build_object('token',r.token,'response',r.response);
 end if;
 if p_attempt>0 and not exists(select 1 from public.source_extraction_calls where part_id=p.id and attempt=p_attempt-1 and response is not null) then
  raise exception 'invalid: Extraction attempts must be sequential' using errcode='22023'; end if;
 select * into credit from public.ai_credit_state(i.organization_id);
 available:=greatest(0,credit.included_micros-credit.included_used_micros)+greatest(0,credit.purchased_granted_micros-credit.purchased_spent_micros);
 select coalesce(sum(calls.reserved_micros),0) into held from public.source_extraction_calls calls join public.source_document_parts parts on parts.id=calls.part_id
  where parts.organization_id=i.organization_id and calls.response is null;
 if available is null or available-held<3061440 then raise exception 'forbidden: Insufficient unreserved source credit' using errcode='42501'; end if;
 insert into public.source_extraction_calls(part_id,attempt,model,reserved_micros) values(p.id,p_attempt,p_model,3061440) returning * into r;
 return jsonb_build_object('token',r.token,'response',null);
end $$;
commit;

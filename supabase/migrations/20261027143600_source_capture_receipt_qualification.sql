-- PM-663: correlate the actual review UUID rather than a shadowing part ID.
begin;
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
 update public.source_intake set state=case when cardinality(p_gaps)>0 then 'failed' when exists(
   select 1 from public.invoice_capture_reviews where id=any(p_reviews) and state not in ('confirmed','linked','rejected')) then 'review' else 'complete' end,
  receipt=jsonb_build_object('version','gmail-capture-v1','reviews',p_reviews,'gaps',p_gaps,'state',p_state),
  last_error_code=case when cardinality(p_gaps)>0 then 'invalid_source' end,
  lease_token=null,lease_until=null,completed_at=clock_timestamp() where id=i.id;
end $$;
commit;

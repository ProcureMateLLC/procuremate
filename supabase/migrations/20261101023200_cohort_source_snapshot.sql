-- PM676: real, minimal source read with an epoch-bound publication receipt.
begin;
set local lock_timeout='10s';

create function procurement_cohort.source_batch(p_quarter text,p_revision uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare start_date date; end_date date; result jsonb;
begin
 if p_quarter is null or p_quarter!~'^20[0-9]{2}-Q[1-4]$' then
  raise exception 'invalid: Fixed completed quarter required' using errcode='22023'; end if;
 start_date:=make_date(left(p_quarter,4)::int,(right(p_quarter,1)::int-1)*3+1,1);
 end_date:=(start_date+interval '3 months')::date;
 if end_date>current_date then raise exception 'invalid: Completed quarter required' using errcode='22023'; end if;
 with eligible_files as (
  select i.id, i.organization_id, i.receipt, a.id authorization_id, a.issued_at,
   v.business_id, o.vertical, consent.revision,
   least(a.expires_at,v.expires_at,r.expires_at,vr.expires_at) expires_at
  from procurement_cohort.files f join public.source_intake i on i.id=f.file_id
  join procurement_cohort.file_authorizations a on a.id=f.authorization_id
  join procurement_cohort.reviewers r on r.user_id=a.reviewer_id
  join procurement_cohort.business_verifications v on v.organization_id=a.organization_id
  join procurement_cohort.reviewers vr on vr.user_id=v.reviewer_id
  join public.source_connections c on c.id=i.connection_id and c.organization_id=i.organization_id
  join public.organizations o on o.id=i.organization_id and o.deleted_at is null
  join public.procurement_cohort_opt_ins consent on consent.organization_id=i.organization_id
  where procurement_cohort.authorization_current(a.id) and consent.opted_in
   and consent.policy_version='procurement-cohort-local-v1'
   and c.provider='file' and c.purpose='purchasing' and c.status='active' and c.own_analytics
   and a.organization_id=i.organization_id and a.uploader_id::text=i.payload->>'uploadedBy'
   and a.file_hash=i.payload->>'fileHash' and a.namespace=i.payload->>'namespace'
   and i.received_at>a.issued_at and i.state in ('review','complete')
 ), records as (
  select f.*, receipt.value->'purchase'->>'claimId' claim_id,
   receipt.value->'purchase'->>'evidenceId' evidence_id
  from eligible_files f cross join lateral jsonb_each(coalesce(f.receipt,'{}')) receipt
  where receipt.value->>'state'='confirmed'
 ), eligible_claims as (
  select r.*, e.id eid, c.id cid from records r
  join public.purchase_source_claims c on c.id::text=r.claim_id and c.organization_id=r.organization_id
  join public.purchase_evidence e on e.id::text=r.evidence_id and e.claim_id=c.id and e.organization_id=r.organization_id
  where c.created_at>r.issued_at and e.ingested_at>r.issued_at and e.own_analytics
   and e.transform_version='manual-purchase-import-v1'
   -- A linked/matched/revised or imported restricted ancestor never gets licensed
   -- by a new file or consent. Unrecognized lineage fails closed.
   and (select count(*) from public.purchase_evidence other where other.claim_id=c.id)=1
   and (select count(*) from records other where other.claim_id=r.claim_id)=1
   and not exists(select 1 from public.source_intake other cross join lateral jsonb_each(coalesce(other.receipt,'{}')) receipt
     where other.id<>r.id and coalesce(receipt.value->'purchase'->>'claimId',receipt.value->>'claimId')=r.claim_id)
 ), baskets as (
  select r.organization_id,r.business_id,r.vertical,r.revision,r.authorization_id,r.eid,r.cid,r.expires_at,
   min(s.business_date) business_date, jsonb_agg(distinct s.canonical_item_id order by s.canonical_item_id) product_ids
  from eligible_claims r join public.spend_events s on s.claim_id=r.cid and s.organization_id=r.organization_id
  where s.verification_state='verified' and s.measure_kind='verified_purchase' and s.original_event_id is null
   and s.amount_minor>0 and s.business_date>=start_date and s.business_date<end_date and s.canonical_item_id is not null
   and not exists(select 1 from public.spend_events amendment where amendment.original_event_id=s.id)
   and not exists(select 1 from public.spend_events missing where missing.claim_id=r.cid
    and (missing.measure_kind<>'verified_purchase' or missing.canonical_item_id is null or missing.original_event_id is not null))
  group by r.organization_id,r.business_id,r.vertical,r.revision,r.authorization_id,r.eid,r.cid,r.expires_at
 ), organizations as (
  select organization_id,business_id,vertical,revision,
   jsonb_agg(jsonb_build_object('kind','verified_procurement','organizationId',organization_id,'purchaseId',cid,
    'businessDate',business_date,'productIds',product_ids,'evidenceFactIds',jsonb_build_array(eid)) order by cid) baskets,
   jsonb_agg(jsonb_build_object('id',eid,'organizationId',organization_id,'parents',jsonb_build_array(authorization_id),
    'purpose','cross_business_procurement','crossOrgAllowed',true,'expiresAt',expires_at) order by eid) evidence,
   jsonb_agg(distinct jsonb_build_object('id',authorization_id,'organizationId',organization_id,'parents','[]'::jsonb,
    'purpose','cross_business_procurement','crossOrgAllowed',true,'expiresAt',expires_at)) authorizations
  from baskets group by organization_id,business_id,vertical,revision
 ) select jsonb_build_object('quarter',p_quarter,'sourceRevision',p_revision,'checkedAt',clock_timestamp(),
  'organizations',coalesce(jsonb_agg(jsonb_build_object('organizationId',organization_id,'independentBusinessId',business_id,
   'vertical',vertical,'consentRevision',revision,'baskets',baskets,'lineage',evidence||authorizations) order by organization_id),'[]'::jsonb)) into result
 from organizations;
 if octet_length(result::text)>16000000 or jsonb_array_length(result->'organizations')>5000
  or (select coalesce(sum(jsonb_array_length(x->'baskets')),0) from jsonb_array_elements(result->'organizations') x)>10000
  or exists(select 1 from jsonb_array_elements(result->'organizations') x where jsonb_array_length(x->'baskets')>1000
   or jsonb_array_length(x->'lineage')>5000) then
  raise exception 'Cohort input budget exceeded; no partial result' using errcode='54000'; end if;
 return result;
end $$;
revoke all on function procurement_cohort.source_batch(text,uuid) from public,anon,authenticated,service_role;

create function public.read_procurement_cohort_source_v1(p_quarter text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e bigint; rid uuid:=gen_random_uuid(); batch jsonb;
begin
 select epoch into e from procurement_cohort.state where singleton for update;
 batch:=procurement_cohort.source_batch(p_quarter,rid);
 delete from procurement_cohort.source_snapshots where created_at<clock_timestamp()-interval '5 minutes';
 insert into procurement_cohort.source_snapshots(id,epoch,quarter,batch) values(rid,e,p_quarter,batch);
 return batch;
end $$;
revoke all on function public.read_procurement_cohort_source_v1(text) from public,anon,authenticated;
grant execute on function public.read_procurement_cohort_source_v1(text) to service_role;

-- Final writer validation of the approved privacy bounds. The application still
-- owns ranking/building; a privileged caller cannot invent support or businesses.
create function procurement_cohort.assert_segment(p_batch jsonb,p_segment jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare item jsonb; votes integer; population integer; participant jsonb; expected_ids jsonb; supplied_ids jsonb;
begin
 for participant in select * from jsonb_array_elements(p_segment->'participants') loop
  select jsonb_agg(l->>'id' order by l->>'id') into expected_ids
   from jsonb_array_elements(p_batch->'organizations') o cross join lateral jsonb_array_elements(o->'lineage') l
   where o->>'organizationId'=participant->>'organizationId';
  select jsonb_agg(x order by x) into supplied_ids from jsonb_array_elements_text(participant->'lineageIds') x;
  if expected_ids is null or expected_ids is distinct from supplied_ids then
   raise exception 'forbidden: Complete actual provenance required' using errcode='42501'; end if;
 end loop;
 for item in select * from jsonb_array_elements(p_segment->'items') loop
  with orgs as (
   select o from jsonb_array_elements(p_batch->'organizations') o
   where o->>'vertical'=p_segment->>'vertical'
    and not exists(select 1 from jsonb_array_elements(p_batch->'organizations') peer
     where peer->>'independentBusinessId'=o->>'independentBusinessId' and peer->>'vertical'<>o->>'vertical')
  ), keys as (
   select distinct o->>'independentBusinessId' business, p.id key, 1 size
   from orgs cross join lateral jsonb_array_elements(o->'baskets') b cross join lateral jsonb_array_elements_text(b->'productIds') p(id)
   union
   select distinct o->>'independentBusinessId', a.id||':'||b.id, 2
   from orgs cross join lateral jsonb_array_elements(o->'baskets') basket
    cross join lateral jsonb_array_elements_text(basket->'productIds') a(id)
    cross join lateral jsonb_array_elements_text(basket->'productIds') b(id) where a.id<b.id
  ), capped as (select *,row_number() over(partition by business,size order by key) n from keys)
  select count(distinct business) filter(where n<=10 and key=(select string_agg(x,':' order by x) from jsonb_array_elements_text(item->'productIds') x)),
   count(distinct business) into votes,population from capped;
  if votes<11 or population-votes<11 then
   raise exception 'forbidden: Independent-business support and suppression required' using errcode='42501'; end if;
 end loop;
 if exists(select 1 from jsonb_array_elements(p_batch->'organizations') o
   where o->>'vertical'=p_segment->>'vertical'
    and not exists(select 1 from jsonb_array_elements(p_batch->'organizations') peer
     where peer->>'independentBusinessId'=o->>'independentBusinessId' and peer->>'vertical'<>o->>'vertical')
    and not exists(select 1 from jsonb_array_elements(p_segment->'participants') p where p->>'organizationId'=o->>'organizationId')) then
  raise exception 'forbidden: Complete fixed cohort required' using errcode='42501'; end if;
end $$;
revoke all on function procurement_cohort.assert_segment(jsonb,jsonb) from public,anon,authenticated,service_role;

-- Preserve the established aggregation validator; only the new authorized
-- snapshot wrapper can call it. No worker-supplied boolean is source authority.
alter function public.publish_procurement_cohort_v1(text,jsonb) set schema procurement_cohort;
revoke all on function procurement_cohort.publish_procurement_cohort_v1(text,jsonb) from public,anon,authenticated,service_role;
create function public.publish_procurement_cohort_v1(p_expected_epoch text,p_release jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare snapshot procurement_cohort.source_snapshots; e bigint; result jsonb; participant jsonb; organization jsonb; segment jsonb;
begin
 select epoch into e from procurement_cohort.state where singleton for update;
 select * into snapshot from procurement_cohort.source_snapshots where id=(p_release->>'sourceRevision')::uuid;
 if not found or p_expected_epoch is distinct from e::text or snapshot.epoch<>e
  or snapshot.quarter is distinct from p_release->>'quarter' or snapshot.created_at<clock_timestamp()-interval '60 seconds' then
  raise exception 'Cohort authorization changed' using errcode='40001'; end if;
 if snapshot.published is not null then
  if snapshot.published->'release' is distinct from p_release then
   raise exception 'conflict: Source snapshot already consumed' using errcode='PT409'; end if;
  return snapshot.published->'result';
 end if;
 -- Recheck expiry and every actual source, financial lineage and identity. This
 -- also protects against administrative changes not yet reflected in an epoch.
 if (procurement_cohort.source_batch(snapshot.quarter,snapshot.id)-'checkedAt') is distinct from (snapshot.batch-'checkedAt') then
  raise exception 'Cohort authorization changed' using errcode='40001'; end if;
 for segment in select * from jsonb_array_elements(p_release->'segments') loop
  perform procurement_cohort.assert_segment(snapshot.batch,segment);
  for participant in select * from jsonb_array_elements(segment->'participants') loop
   select x into organization from jsonb_array_elements(snapshot.batch->'organizations') x
    where x->>'organizationId'=participant->>'organizationId' and x->>'vertical'=segment->>'vertical';
   if organization is null or organization->'consentRevision' is distinct from participant->'consentRevision'
    or exists(select 1 from jsonb_array_elements_text(participant->'lineageIds') id where not exists(
     select 1 from jsonb_array_elements(organization->'lineage') l where l->>'id'=id)) then
    raise exception 'forbidden: Actual authorized provenance required' using errcode='42501'; end if;
  end loop;
 end loop;
 result:=procurement_cohort.publish_procurement_cohort_v1(p_expected_epoch,p_release);
 update procurement_cohort.source_snapshots set published=jsonb_build_object('release',p_release,'result',result) where id=snapshot.id;
 return result;
end $$;
revoke all on function public.publish_procurement_cohort_v1(text,jsonb) from public,anon,authenticated;
grant execute on function public.publish_procurement_cohort_v1(text,jsonb) to service_role;

-- A cached release must not outlive current human authority even without a rebuild.
alter function public.read_procurement_cohort_v1(uuid,uuid) set schema procurement_cohort;
revoke all on function procurement_cohort.read_procurement_cohort_v1(uuid,uuid) from public,anon,authenticated,service_role;
create function public.read_procurement_cohort_v1(p_release_id uuid,p_organization_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select procurement_cohort.read_procurement_cohort_v1(p_release_id,p_organization_id)
 where not exists(select 1 from procurement_cohort.participants p cross join lateral unnest(p.lineage_ids) lid
  join procurement_cohort.file_authorizations a on a.id=lid where p.release_id=p_release_id and not procurement_cohort.authorization_current(a.id))
$$;
revoke all on function public.read_procurement_cohort_v1(uuid,uuid) from public,anon,authenticated;
grant execute on function public.read_procurement_cohort_v1(uuid,uuid) to service_role;
notify pgrst,'reload schema';
commit;

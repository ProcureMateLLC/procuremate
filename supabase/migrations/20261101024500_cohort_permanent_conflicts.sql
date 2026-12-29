-- PM676: stale source/frozen-quarter conflicts are permanent. SQLSTATE40001
-- caused PostgREST transaction retries of the same invalid snapshot until timeout.
begin;
create or replace function procurement_cohort.publish_procurement_cohort_v1(p_expected_epoch text,p_release jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e bigint; s jsonb; p jsonb; i jsonb; consent public.procurement_cohort_opt_ins;
 previous procurement_cohort.releases; rid uuid; fp text; ids jsonb:='[]'::jsonb;
 q text; qend date; expiry timestamptz;
begin
 select epoch into e from procurement_cohort.state where singleton for update;
 if p_expected_epoch is null or p_expected_epoch<>e::text then raise exception 'Cohort authorization changed' using errcode='PT409'; end if;
 if p_release is null or jsonb_typeof(p_release)<>'object' or octet_length(p_release::text)>2000000
 or not(p_release ?& array['policyVersion','quarter','sourceRevision','segments'])
 or p_release-array['policyVersion','quarter','sourceRevision','segments']<>'{}'::jsonb
 or p_release->>'policyVersion' is distinct from 'procurement-cohort-local-v1'
 or jsonb_typeof(p_release->'segments') is distinct from 'array' or jsonb_array_length(p_release->'segments')>11 then
 raise exception 'Invalid bounded cohort release' using errcode='22023'; end if;
 q:=p_release->>'quarter';
 if q is null or q!~'^20[0-9]{2}-Q[1-4]$' then raise exception 'Fixed quarter required' using errcode='22023'; end if;
 qend:=(make_date(left(q,4)::int,(right(q,1)::int-1)*3+1,1)+interval '3 months')::date;
 if qend>current_date then raise exception 'Completed quarter required' using errcode='22023'; end if;
 perform (p_release->>'sourceRevision')::uuid;
 if jsonb_array_length(p_release->'segments')<>(select count(distinct x->>'vertical') from jsonb_array_elements(p_release->'segments') x)
 then raise exception 'Duplicate segment' using errcode='22023'; end if;
 for s in select * from jsonb_array_elements(p_release->'segments') loop
  if jsonb_typeof(s)<>'object' or not(s ?& array['vertical','items','expiresAt','participants'])
   or s-array['vertical','items','expiresAt','participants']<>'{}'::jsonb
   or s->>'vertical' not in ('homeless_shelter','grocery_store','pharmacy','food_bank','medical_clinic','restaurant','nursing_home','hardware','nonprofit','it','other')
   or jsonb_typeof(s->'items') is distinct from 'array' or jsonb_array_length(s->'items') not between 1 and 20
   or jsonb_typeof(s->'participants') is distinct from 'array' or jsonb_array_length(s->'participants') not between 22 and 5000 then
    raise exception 'Invalid cohort segment' using errcode='22023'; end if;
  expiry:=(s->>'expiresAt')::timestamptz;
  if expiry is null or expiry<=clock_timestamp() or expiry>clock_timestamp()+interval '5 minutes' then
   raise exception 'Fresh bounded source authorization required' using errcode='22023'; end if;
  for i in select * from jsonb_array_elements(s->'items') loop
   if jsonb_typeof(i)<>'object' or not(i ?& array['productIds','reason']) or i-array['productIds','reason']<>'{}'::jsonb
    or i->>'reason' is distinct from 'eligible_industry_procurement' or jsonb_typeof(i->'productIds') is distinct from 'array'
    or jsonb_array_length(i->'productIds') not between 1 and 2 then raise exception 'Private fields forbidden in cohort output' using errcode='22023'; end if;
   perform value::uuid from jsonb_array_elements_text(i->'productIds');
  end loop;
  for p in select * from jsonb_array_elements(s->'participants') loop
   if jsonb_typeof(p)<>'object' or not(p ?& array['organizationId','consentRevision','lineageIds'])
    or p-array['organizationId','consentRevision','lineageIds']<>'{}'::jsonb
    or jsonb_typeof(p->'lineageIds') is distinct from 'array' or jsonb_array_length(p->'lineageIds') not between 1 and 5000 then
     raise exception 'Complete private provenance required' using errcode='22023'; end if;
   select c.* into consent from public.procurement_cohort_opt_ins c join public.organizations o on o.id=c.organization_id
    where c.organization_id=(p->>'organizationId')::uuid and o.deleted_at is null and o.vertical::text=s->>'vertical';
   if not found or not consent.opted_in or consent.revision<>(p->>'consentRevision')::int
    or jsonb_typeof(p->'consentRevision') is distinct from 'number' then
    raise exception 'Live organization consent required' using errcode='42501'; end if;
  end loop;
  fp:=md5(jsonb_build_object('items',s->'items','participants',s->'participants','policy',p_release->'policyVersion')::text);
  select * into previous from procurement_cohort.releases where vertical=s->>'vertical' and quarter=q;
  if found then
   -- No differencing API: a quarter cannot be re-released with a changed cohort or
   -- changed items. Only unchanged source-authority refresh is allowed.
   if previous.invalidated_at is not null or previous.fingerprint<>fp then raise exception 'Frozen quarter cannot be replaced' using errcode='PT409'; end if;
   rid:=previous.id;
   update procurement_cohort.releases set expires_at=expiry,source_revision=(p_release->>'sourceRevision')::uuid,epoch=e where id=rid;
   insert into procurement_cohort.audit(event,release_id,epoch) values('refresh',rid,e);
  else
   insert into procurement_cohort.releases(vertical,quarter,policy_version,epoch,fingerprint,items,participant_count,source_revision,expires_at)
    values(s->>'vertical',q,p_release->>'policyVersion',e,fp,s->'items',jsonb_array_length(s->'participants'),(p_release->>'sourceRevision')::uuid,expiry) returning id into rid;
   for p in select * from jsonb_array_elements(s->'participants') loop
    insert into procurement_cohort.participants values(rid,(p->>'organizationId')::uuid,(p->>'consentRevision')::int,
     array(select value::uuid from jsonb_array_elements_text(p->'lineageIds')));
   end loop;
   insert into procurement_cohort.audit(event,release_id,epoch) values('build',rid,e);
  end if;
  ids:=ids||jsonb_build_array(rid);
 end loop;
 return jsonb_build_object('releaseIds',ids,'epoch',e::text);
end $$;
create or replace function public.publish_procurement_cohort_v1(p_expected_epoch text,p_release jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare snapshot procurement_cohort.source_snapshots; e bigint; result jsonb; participant jsonb; organization jsonb; segment jsonb;
begin
 select epoch into e from procurement_cohort.state where singleton for update;
 select * into snapshot from procurement_cohort.source_snapshots where id=(p_release->>'sourceRevision')::uuid;
 if not found or p_expected_epoch is distinct from e::text or snapshot.epoch<>e
  or snapshot.quarter is distinct from p_release->>'quarter' or snapshot.created_at<clock_timestamp()-interval '60 seconds' then
  raise exception 'Cohort authorization changed' using errcode='PT409'; end if;
 if snapshot.published is not null then
  if snapshot.published->'release' is distinct from p_release then
   raise exception 'conflict: Source snapshot already consumed' using errcode='PT409'; end if;
  return snapshot.published->'result';
 end if;
 -- Recheck expiry and every actual source, financial lineage and identity. This
 -- also protects against administrative changes not yet reflected in an epoch.
 if (procurement_cohort.source_batch(snapshot.quarter,snapshot.id)-'checkedAt') is distinct from (snapshot.batch-'checkedAt') then
  raise exception 'Cohort authorization changed' using errcode='PT409'; end if;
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

commit;

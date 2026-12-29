-- PM676 / procurement-cohort-source-decision-v1. Prospective files only.
-- No production reviewer is provisioned. Financial v1 cross_org remains false.
begin;
set local lock_timeout='10s';

create table procurement_cohort.reviewers (
 user_id uuid primary key references auth.users(id),
 provisioned_by text not null check(length(provisioned_by) between 3 and 300),
 authorization_reference text not null check(length(authorization_reference) between 3 and 300),
 expires_at timestamptz not null,
 revoked_at timestamptz
);
create table procurement_cohort.business_groups (
 id uuid primary key default gen_random_uuid(),
 identity_digest text unique not null check(identity_digest ~ '^[a-f0-9]{64}$')
);
create table procurement_cohort.business_verifications (
 organization_id uuid primary key references public.organizations(id),
 business_id uuid not null references procurement_cohort.business_groups(id),
 reviewer_id uuid not null references procurement_cohort.reviewers(user_id),
 verification_reference text not null check(length(verification_reference) between 3 and 300),
 verified_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 revoked_at timestamptz
);
create table procurement_cohort.file_authorizations (
 id uuid primary key,
 policy_version text not null default 'procurement-cohort-source-decision-v1'
  check(policy_version='procurement-cohort-source-decision-v1'),
 organization_id uuid not null references public.organizations(id),
 uploader_id uuid not null references public.users(id),
 reviewer_id uuid not null references procurement_cohort.reviewers(user_id),
 file_hash text not null unique check(file_hash ~ '^[a-f0-9]{64}$'),
 namespace text not null check(namespace ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
 source_basis_reference text not null check(length(source_basis_reference) between 3 and 300),
 issued_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 revoked_at timestamptz
);
create table procurement_cohort.files (
 file_id uuid primary key references public.source_intake(id),
 authorization_id uuid unique not null references procurement_cohort.file_authorizations(id)
);
create table procurement_cohort.source_snapshots (
 id uuid primary key,
 epoch bigint not null,
 quarter text not null,
 batch jsonb not null,
 created_at timestamptz not null default clock_timestamp(),
 published jsonb
);
create table procurement_cohort.source_audit (
 id bigint generated always as identity primary key,
 action text not null,
 actor_id uuid,
 organization_id uuid,
 receipt_id uuid,
 created_at timestamptz not null default clock_timestamp()
);
alter table procurement_cohort.reviewers enable row level security;
alter table procurement_cohort.business_groups enable row level security;
alter table procurement_cohort.business_verifications enable row level security;
alter table procurement_cohort.file_authorizations enable row level security;
alter table procurement_cohort.files enable row level security;
alter table procurement_cohort.source_snapshots enable row level security;
alter table procurement_cohort.source_audit enable row level security;
revoke all on all tables in schema procurement_cohort from public,anon,authenticated,service_role;
revoke all on all sequences in schema procurement_cohort from public,anon,authenticated,service_role;

-- Capability provisioning is deliberately schema-owner-only, without an app RPC.
-- Neither a JWT metadata flag nor an organization role can confer this capability.
create function procurement_cohort.assert_reviewer(p_organization uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
 if auth.role() is distinct from 'authenticated' or actor is null or not exists(
  select 1 from procurement_cohort.reviewers r join public.users u on u.id=r.user_id
  join public.organizations o on o.id=u.organization_id
  where r.user_id=actor and r.revoked_at is null and r.expires_at>clock_timestamp()
   and u.removed_at is null and o.deleted_at is null and u.organization_id<>p_organization
   and not exists(select 1 from procurement_cohort.business_verifications a
    join procurement_cohort.business_verifications b on b.business_id=a.business_id
    where a.organization_id=u.organization_id and b.organization_id=p_organization)) then
  raise exception 'forbidden: Independent provisioned human reviewer required' using errcode='42501';
 end if;
 return actor;
end $$;
revoke all on function procurement_cohort.assert_reviewer(uuid) from public,anon,authenticated,service_role;

create function public.review_procurement_cohort_source_v1(p_command jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid; org uuid; bid uuid; receipt procurement_cohort.file_authorizations;
 expiry timestamptz; action text:=p_command->>'action'; rid uuid;
begin
 if jsonb_typeof(p_command) is distinct from 'object' then
  raise exception 'invalid: Review command required' using errcode='22023'; end if;
 org:=(p_command->>'organizationId')::uuid;
 actor:=procurement_cohort.assert_reviewer(org);
 perform 1 from public.organizations where id=org and deleted_at is null;
 if not found then raise exception 'forbidden: Organization unavailable' using errcode='42501'; end if;
 -- Serialize with snapshots, publication and all rights withdrawal.
 perform 1 from procurement_cohort.state where singleton for update;
 if action='verify_business' then
  if p_command-array['action','organizationId','identityDigest','reference','expiresAt']<>'{}'::jsonb
   or coalesce(p_command->>'identityDigest','')!~'^[a-f0-9]{64}$'
   or coalesce(length(p_command->>'reference'),0) not between 3 and 300 then
   raise exception 'invalid: Verified business identity and evidence reference required' using errcode='22023'; end if;
  expiry:=(p_command->>'expiresAt')::timestamptz;
  if expiry is null or expiry<=clock_timestamp() or expiry>(select expires_at from procurement_cohort.reviewers where user_id=actor) then
   raise exception 'invalid: Review must expire within reviewer authorization' using errcode='22023'; end if;
  insert into procurement_cohort.business_groups(identity_digest) values(p_command->>'identityDigest')
   on conflict(identity_digest) do update set identity_digest=excluded.identity_digest returning id into bid;
  -- A reviewer cannot certify its own related organization through a new digest.
  if exists(select 1 from procurement_cohort.business_verifications v join public.users u on u.organization_id=v.organization_id
   where u.id=actor and v.business_id=bid) then
   raise exception 'forbidden: Independent provisioned human reviewer required' using errcode='42501'; end if;
  if exists(select 1 from procurement_cohort.business_verifications where organization_id=org and business_id<>bid) then
   raise exception 'conflict: Business grouping requires separately reviewed correction' using errcode='PT409'; end if;
  insert into procurement_cohort.business_verifications(organization_id,business_id,reviewer_id,verification_reference,expires_at)
   values(org,bid,actor,p_command->>'reference',expiry)
   on conflict(organization_id) do update set reviewer_id=excluded.reviewer_id,
    verification_reference=excluded.verification_reference,expires_at=excluded.expires_at,verified_at=clock_timestamp(),revoked_at=null;
  rid:=bid;
 elsif action='authorize_file' then
  if p_command-array['action','organizationId','requestId','uploaderId','fileHash','namespace','reference','expiresAt','originalOperatorFile']<>'{}'::jsonb
   or p_command->'originalOperatorFile' is distinct from 'true'::jsonb
   or coalesce(p_command->>'fileHash','')!~'^[a-f0-9]{64}$'
   or coalesce(p_command->>'namespace','')!~'^[a-z0-9][a-z0-9_-]{0,63}$'
   or coalesce(length(p_command->>'reference'),0) not between 3 and 300 then
   raise exception 'invalid: Prospective original-file review required' using errcode='22023'; end if;
  rid:=(p_command->>'requestId')::uuid; expiry:=(p_command->>'expiresAt')::timestamptz;
  if rid is null or expiry is null or expiry<=clock_timestamp() or not exists(
   select 1 from procurement_cohort.business_verifications v join procurement_cohort.reviewers r on r.user_id=v.reviewer_id
   where v.organization_id=org and v.revoked_at is null and v.expires_at>=expiry and r.revoked_at is null and r.expires_at>=expiry)
   or expiry>(select expires_at from procurement_cohort.reviewers where user_id=actor)
   or not exists(select 1 from public.users where id=(p_command->>'uploaderId')::uuid and organization_id=org
    and role in ('owner','manager') and removed_at is null) then
   raise exception 'forbidden: Current business review and uploader required' using errcode='42501'; end if;
  select * into receipt from procurement_cohort.file_authorizations where id=rid;
  if found then
   if receipt.organization_id<>org or receipt.uploader_id<>(p_command->>'uploaderId')::uuid
    or receipt.file_hash<>p_command->>'fileHash' or receipt.namespace<>p_command->>'namespace'
    or receipt.source_basis_reference<>p_command->>'reference' or receipt.expires_at<>expiry
    or receipt.reviewer_id<>actor or receipt.revoked_at is not null then
    raise exception 'conflict: Source authorization changed' using errcode='PT409'; end if;
   return jsonb_build_object('version',1,'receiptId',rid);
  end if;
  if exists(select 1 from public.source_intake where payload->>'fileHash'=p_command->>'fileHash') then
   raise exception 'forbidden: Existing source evidence cannot be promoted' using errcode='42501'; end if;
  insert into procurement_cohort.file_authorizations(id,organization_id,uploader_id,reviewer_id,file_hash,namespace,source_basis_reference,expires_at)
   values(rid,org,(p_command->>'uploaderId')::uuid,actor,p_command->>'fileHash',p_command->>'namespace',p_command->>'reference',expiry);
 elsif action='revoke_business' then
  if p_command-array['action','organizationId']<>'{}'::jsonb then
   raise exception 'invalid: Revocation scope required' using errcode='22023'; end if;
  update procurement_cohort.business_verifications set revoked_at=coalesce(revoked_at,clock_timestamp()) where organization_id=org returning business_id into rid;
  if not found then raise exception 'forbidden: Business verification unavailable' using errcode='42501'; end if;
 elsif action='revoke_file' then
  if p_command-array['action','organizationId','receiptId']<>'{}'::jsonb then
   raise exception 'invalid: Revocation scope required' using errcode='22023'; end if;
  rid:=(p_command->>'receiptId')::uuid;
  update procurement_cohort.file_authorizations set revoked_at=coalesce(revoked_at,clock_timestamp()) where id=rid and organization_id=org;
  if not found then raise exception 'forbidden: Source authorization unavailable' using errcode='42501'; end if;
 else raise exception 'invalid: Review action required' using errcode='22023';
 end if;
 perform public.invalidate_procurement_cohort_v1(org);
 insert into procurement_cohort.source_audit(action,actor_id,organization_id,receipt_id) values(action,actor,org,rid);
 return jsonb_build_object('version',1,'receiptId',rid);
end $$;
revoke all on function public.review_procurement_cohort_source_v1(jsonb) from public,anon,service_role;
grant execute on function public.review_procurement_cohort_source_v1(jsonb) to authenticated;

create function procurement_cohort.authorization_current(p_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from procurement_cohort.file_authorizations a
 join procurement_cohort.reviewers r on r.user_id=a.reviewer_id
 join procurement_cohort.business_verifications v on v.organization_id=a.organization_id
 join procurement_cohort.reviewers vr on vr.user_id=v.reviewer_id
 join public.users issuer on issuer.id=r.user_id and issuer.removed_at is null
 join public.users verifier on verifier.id=vr.user_id and verifier.removed_at is null
 join public.users uploader on uploader.id=a.uploader_id and uploader.organization_id=a.organization_id and uploader.removed_at is null
 where a.id=p_id and a.revoked_at is null and a.expires_at>statement_timestamp()
 and r.revoked_at is null and r.expires_at>statement_timestamp()
 and v.revoked_at is null and v.expires_at>statement_timestamp()
 and vr.revoked_at is null and vr.expires_at>statement_timestamp()
 and issuer.organization_id<>a.organization_id and verifier.organization_id<>a.organization_id
 and not exists(select 1 from procurement_cohort.business_verifications own
   where own.organization_id in (issuer.organization_id,verifier.organization_id) and own.business_id=v.business_id))
$$;
revoke all on function procurement_cohort.authorization_current(uuid) from public,anon,authenticated,service_role;

-- v1 callers keep the false-only contract. This explicit v2 receipt can only bind
-- a new original file; retrying that same binding does not create permission.
create function public.retain_purchase_file_v2(p_input jsonb,p_authorization uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a procurement_cohort.file_authorizations; result jsonb; fid uuid; h text;
begin
 perform public.invoice_capture_assert_access_v1();
 h:=encode(extensions.digest(convert_to(p_input->>'content','UTF8'),'sha256'),'hex');
 select * into a from procurement_cohort.file_authorizations where id=p_authorization;
 if not found or a.organization_id<>public.current_organization_id() or a.uploader_id<>auth.uid()
  or a.file_hash is distinct from h or a.namespace is distinct from p_input->>'namespace'
  or not procurement_cohort.authorization_current(a.id) then
  raise exception 'forbidden: Current prospective file authorization required' using errcode='42501'; end if;
 result:=public.retain_purchase_file_v1(p_input); fid:=(result->>'fileId')::uuid;
 perform 1 from procurement_cohort.state where singleton for update;
 if not procurement_cohort.authorization_current(a.id) then
  raise exception 'forbidden: Current prospective file authorization required' using errcode='42501'; end if;
 if exists(select 1 from procurement_cohort.files where file_id=fid and authorization_id=a.id) then return result; end if;
 if exists(select 1 from public.source_intake i where i.payload->>'fileHash'=h and (i.id<>fid or i.received_at<=a.issued_at))
  or exists(select 1 from public.source_intake where id=fid and (review_document is not null or receipt is not null
    or xmin::text::bigint<>txid_current())) then
  raise exception 'forbidden: Existing source evidence cannot be promoted' using errcode='42501'; end if;
 insert into procurement_cohort.files values(fid,a.id);
 insert into procurement_cohort.source_audit(action,actor_id,organization_id,receipt_id) values('retain',auth.uid(),a.organization_id,a.id);
 return result;
end $$;
revoke all on function public.retain_purchase_file_v2(jsonb,uuid) from public,anon,service_role;
grant execute on function public.retain_purchase_file_v2(jsonb,uuid) to authenticated;

-- Revocation and grants are private. Any administrative capability withdrawal
-- still invalidates before acknowledging the write; application roles cannot write.
create function procurement_cohort.reviewer_changed() returns trigger
language plpgsql security definer set search_path='' as $$
declare org uuid;
begin
 for org in select organization_id from procurement_cohort.file_authorizations where reviewer_id=old.user_id
  union select organization_id from procurement_cohort.business_verifications where reviewer_id=old.user_id loop
  perform public.invalidate_procurement_cohort_v1(org);
 end loop;
 return new;
end $$;
revoke all on function procurement_cohort.reviewer_changed() from public,anon,authenticated,service_role;
create trigger cohort_reviewer_changed after update or delete on procurement_cohort.reviewers
 for each row execute function procurement_cohort.reviewer_changed();

create function procurement_cohort.authorization_changed() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 perform public.invalidate_procurement_cohort_v1(case when tg_op='DELETE' then old.organization_id else new.organization_id end);
 return case when tg_op='DELETE' then old else new end;
end $$;
revoke all on function procurement_cohort.authorization_changed() from public,anon,authenticated,service_role;
create trigger cohort_file_authority_changed after update or delete on procurement_cohort.file_authorizations
 for each row execute function procurement_cohort.authorization_changed();
create trigger cohort_business_authority_changed after insert or update or delete on procurement_cohort.business_verifications
 for each row execute function procurement_cohort.authorization_changed();

create function procurement_cohort.file_changed() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from procurement_cohort.files where file_id=old.id) then
  perform public.invalidate_procurement_cohort_v1(old.organization_id);
 end if;
 return new;
end $$;
revoke all on function procurement_cohort.file_changed() from public,anon,authenticated,service_role;
create trigger cohort_file_changed after update of receipt,review_document,payload,state on public.source_intake
 for each row when (row(old.receipt,old.review_document,old.payload,old.state) is distinct from row(new.receipt,new.review_document,new.payload,new.state))
 execute function procurement_cohort.file_changed();

-- Keep authorization in the existing cohort epoch. New financial evidence for a
-- permitted claim can introduce a restricted ancestor and must invalidate it.
create function procurement_cohort.financial_changed() returns trigger
language plpgsql security definer set search_path='' as $$
declare org uuid;
begin
 org:=case when tg_op='DELETE' then old.organization_id else new.organization_id end;
 if exists(select 1 from procurement_cohort.file_authorizations where organization_id=org) then
  perform public.invalidate_procurement_cohort_v1(org);
 end if;
 return case when tg_op='DELETE' then old else new end;
end $$;
revoke all on function procurement_cohort.financial_changed() from public,anon,authenticated,service_role;
create trigger cohort_financial_evidence_changed after insert or update or delete on public.purchase_evidence
 for each row execute function procurement_cohort.financial_changed();
create trigger cohort_financial_fact_changed after update or delete on public.spend_events
 for each row execute function procurement_cohort.financial_changed();

commit;

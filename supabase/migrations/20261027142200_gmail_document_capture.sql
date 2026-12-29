-- PM-663/680. Durable processing metadata only: existing invoice drafts and
-- financial/AI ledgers remain authoritative. No provider or scheduler activation.
begin;
create table public.source_document_parts (
 id uuid primary key default gen_random_uuid(),
 connection_id uuid not null references public.source_connections(id),
 organization_id uuid not null references public.organizations(id),
 object_id text not null,
 source_hash text not null check(source_hash ~ '^[a-f0-9]{64}$'),
 mime text not null check(mime in ('application/pdf','image/png','image/jpeg','image/webp','text/plain')),
 source_path text not null unique,
 retained_hash text check(retained_hash ~ '^[a-f0-9]{64}$'),
 review_id uuid unique references public.invoice_capture_reviews(id),
 source_revision text,
 source_received_at timestamptz,
 evidence_kind text,
 created_at timestamptz not null default clock_timestamp(),
 unique(connection_id,object_id,source_hash)
);
create table public.source_extraction_calls (
 part_id uuid not null references public.source_document_parts(id),
 attempt integer not null check(attempt between 0 and 3),
 token uuid not null unique default gen_random_uuid(),
 model text not null check(model='claude-sonnet-4-6'),
 reserved_micros bigint not null check(reserved_micros=3061440),
 response jsonb,
 actual_micros bigint check(actual_micros>=0),
 response_hash text,
 created_at timestamptz not null default clock_timestamp(),
 settled_at timestamptz,
 primary key(part_id,attempt),
 check((response is null and actual_micros is null and settled_at is null) or
   (response is not null and actual_micros is not null and settled_at is not null))
);
alter table public.source_document_parts enable row level security;
alter table public.source_extraction_calls enable row level security;
revoke all on public.source_document_parts,public.source_extraction_calls from public,anon,authenticated,service_role;

create function public.gmail_assert_claim_v1(p_connection uuid,p_token uuid,p_intake uuid) returns public.source_intake
language plpgsql security definer set search_path='' as $$
declare c public.source_connections; i public.source_intake;
begin
 c:=public.source_assert_worker_v1(p_connection,p_token);
 if c.provider<>'gmail' or c.status<>'active' or c.purpose<>'purchasing' then
  raise exception 'forbidden: Active purchasing source required' using errcode='42501'; end if;
 select * into i from public.source_intake where id=p_intake and connection_id=c.id and organization_id=c.organization_id
  and state='processing' and lease_token=p_token and lease_until>clock_timestamp() for update;
 if not found then raise exception 'forbidden: Current source claim required' using errcode='42501'; end if;
 return i;
end $$;
revoke all on function public.gmail_assert_claim_v1(uuid,uuid,uuid) from public,anon,authenticated,service_role;

create function public.gmail_document_part_v1(p_connection uuid,p_token uuid,p_intake uuid,p_hash text,p_mime text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i public.source_intake; p public.source_document_parts; new_id uuid:=gen_random_uuid(); suffix text;
begin
 i:=public.gmail_assert_claim_v1(p_connection,p_token,p_intake);
 if coalesce(p_hash,'') !~ '^[a-f0-9]{64}$' then raise exception 'invalid: Evidence digest required' using errcode='22023'; end if;
 suffix:=case p_mime when 'application/pdf' then '.pdf' when 'image/png' then '.png' when 'image/jpeg' then '.jpg'
  when 'image/webp' then '.webp' when 'text/plain' then '.mail-evidence.txt' end;
 if suffix is null then raise exception 'invalid: Evidence format required' using errcode='22023'; end if;
 insert into public.source_document_parts(id,connection_id,organization_id,object_id,source_hash,mime,source_path)
  values(new_id,i.connection_id,i.organization_id,i.object_id,p_hash,p_mime,'org/'||i.organization_id||'/source/'||new_id||suffix)
  on conflict(connection_id,object_id,source_hash) do nothing;
 select * into strict p from public.source_document_parts where connection_id=i.connection_id and object_id=i.object_id and source_hash=p_hash for update;
 if p.mime<>p_mime then raise exception 'conflict: Evidence format changed' using errcode='23505'; end if;
 return jsonb_build_object('partId',p.id,'sourcePath',p.source_path,'reviewId',p.review_id);
end $$;
revoke all on function public.gmail_document_part_v1(uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.gmail_document_part_v1(uuid,uuid,uuid,text,text) to service_role;

-- A conservative ceiling for the selected generation: 1M input tokens at the
-- existing $3/MTok price plus 4096 output at $15/MTok. No cache writes, tools
-- with external charges, SDK retries, or model substitution. Holds are NOT
-- reported as actual usage. Foreground AI retains its existing credit policy.
create function public.source_extraction_reserve_v1(p_connection uuid,p_token uuid,p_intake uuid,p_part uuid,p_attempt integer,p_model text,p_max_output integer) returns jsonb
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
 select coalesce(sum(r.reserved_micros),0) into held from public.source_extraction_calls r join public.source_document_parts p on p.id=r.part_id
  where p.organization_id=i.organization_id and r.response is null;
 if available is null or available-held<3061440 then raise exception 'forbidden: Insufficient unreserved source credit' using errcode='42501'; end if;
 insert into public.source_extraction_calls(part_id,attempt,model,reserved_micros) values(p.id,p_attempt,p_model,3061440) returning * into r;
 return jsonb_build_object('token',r.token,'response',null);
end $$;
revoke all on function public.source_extraction_reserve_v1(uuid,uuid,uuid,uuid,integer,text,integer) from public,anon,authenticated,service_role;
grant execute on function public.source_extraction_reserve_v1(uuid,uuid,uuid,uuid,integer,text,integer) to service_role;

-- Settlement can record an already-incurred cost after pause/lease expiry. It
-- cannot authorize another read/call, stage a review, or post a purchase.
create function public.source_extraction_settle_v1(p_token uuid,p_response jsonb,p_cost bigint) returns void
language plpgsql security definer set search_path='' as $$
declare r public.source_extraction_calls; p public.source_document_parts; h text; u jsonb; actual bigint;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
 select part.* into p from public.source_extraction_calls call join public.source_document_parts part on part.id=call.part_id where call.token=p_token;
 if not found then raise exception 'forbidden: Extraction reservation required' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p.organization_id::text||':source-ai-budget',0));
 select * into strict r from public.source_extraction_calls where token=p_token for update;
 h:=encode(extensions.digest(convert_to(p_response::text,'UTF8'),'sha256'),'hex');
 if r.response is not null then
  if r.response_hash is distinct from h or r.actual_micros is distinct from p_cost then raise exception 'conflict: Usage receipt changed' using errcode='23505'; end if;
  return;
 end if;
 u:=p_response->'usage';
 if p_response->>'model' is distinct from r.model or octet_length(p_response::text)>1048576
  or jsonb_typeof(p_response->'content') is distinct from 'array'
  or coalesce(u->>'input_tokens','') !~ '^(0|[1-9][0-9]{0,6})$'
  or coalesce(u->>'output_tokens','') !~ '^(0|[1-9][0-9]{0,6})$'
  or coalesce(u->>'cache_read_input_tokens','0')<>'0' or coalesce(u->>'cache_creation_input_tokens','0')<>'0'
  or (u->>'input_tokens')::bigint>1000000 or (u->>'output_tokens')::bigint>4096 then
  raise exception 'invalid: Complete priced provider usage required' using errcode='22023'; end if;
 actual:=(u->>'input_tokens')::bigint*3+(u->>'output_tokens')::bigint*15;
 if p_cost is distinct from actual or actual>r.reserved_micros then raise exception 'invalid: Usage price mismatch' using errcode='22023'; end if;
 perform public.record_ai_spend(p.organization_id,r.model,'anthropic','invoice',(u->>'input_tokens')::integer,(u->>'output_tokens')::integer,0,0,actual);
 update public.source_extraction_calls set response=p_response,response_hash=h,actual_micros=actual,settled_at=clock_timestamp() where token=p_token;
end $$;
revoke all on function public.source_extraction_settle_v1(uuid,jsonb,bigint) from public,anon,authenticated,service_role;
grant execute on function public.source_extraction_settle_v1(uuid,jsonb,bigint) to service_role;

create function public.gmail_stage_review_v1(p_connection uuid,p_token uuid,p_intake uuid,p_part uuid,p_input jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare i public.source_intake; p public.source_document_parts; c public.source_connections; rid uuid:=gen_random_uuid();
begin
 i:=public.gmail_assert_claim_v1(p_connection,p_token,p_intake);
 select * into strict c from public.source_connections where id=i.connection_id;
 select * into p from public.source_document_parts where id=p_part and connection_id=i.connection_id and object_id=i.object_id for update;
 if not found then raise exception 'forbidden: Source part unavailable' using errcode='42501'; end if;
 if p.review_id is not null then return p.review_id; end if;
 if jsonb_typeof(p_input) is distinct from 'object' or p_input-array['document','retainedHash','sourceRevision','receivedAt','kind']<>'{}'::jsonb
  or p_input#>>'{document,version}' is distinct from 'invoice-document-v2' or p_input#>>'{document,authority}' is distinct from 'draft'
  or jsonb_typeof(p_input#>'{document,lines}') is distinct from 'array' or jsonb_array_length(p_input#>'{document,lines}')>1000
  or coalesce(p_input->>'retainedHash','')!~'^[a-f0-9]{64}$' or octet_length(p_input::text)>1048576
  or coalesce(p_input->>'sourceRevision','')!~'^[0-9]+$' or length(p_input->>'sourceRevision')>40
  or coalesce(p_input->>'kind','') not in ('invoice','receipt','order_confirmation','shipment','cancellation','credit','unknown')
  or not exists(select 1 from public.source_extraction_calls where part_id=p.id and response is not null)
  or exists(select 1 from public.source_extraction_calls where part_id=p.id and response is null)
  or not exists(select 1 from storage.objects where bucket_id='invoices' and name=p.source_path)
  or (p.mime<>'text/plain' and p_input->>'retainedHash'<>p.source_hash) then
  raise exception 'invalid: Retained, metered draft evidence required' using errcode='22023'; end if;
 insert into public.invoice_capture_reviews(id,organization_id,created_by,source_path,source_hash,original_document,document)
  values(rid,c.organization_id,c.operator_id,p.source_path,p_input->>'retainedHash',p_input->'document',p_input->'document');
 update public.source_document_parts set review_id=rid,retained_hash=p_input->>'retainedHash',source_revision=p_input->>'sourceRevision',
  source_received_at=(p_input->>'receivedAt')::timestamptz,evidence_kind=p_input->>'kind' where id=p.id;
 return rid;
end $$;
revoke all on function public.gmail_stage_review_v1(uuid,uuid,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.gmail_stage_review_v1(uuid,uuid,uuid,uuid,jsonb) to service_role;

create function public.gmail_finish_capture_v1(p_connection uuid,p_token uuid,p_intake uuid,p_reviews uuid[],p_gaps text[],p_state text) returns void
language plpgsql security definer set search_path='' as $$
declare i public.source_intake;
begin
 i:=public.gmail_assert_claim_v1(p_connection,p_token,p_intake);
 if p_state is null or p_state not in ('review_required','gap','outside_selection','not_candidate','deleted')
  or p_reviews is null or cardinality(p_reviews)>10 or p_gaps is null or cardinality(p_gaps)>20
  or exists(select 1 from unnest(p_gaps) g where g is null or g!~'^[a-z_]{1,100}$')
  or exists(select 1 from unnest(p_reviews) id where not exists(select 1 from public.source_document_parts p where p.review_id=id and p.connection_id=i.connection_id and p.object_id=i.object_id)) then
  raise exception 'invalid: Source capture receipt required' using errcode='22023'; end if;
 update public.source_intake set state=case when cardinality(p_gaps)>0 then 'failed' when exists(
   select 1 from public.invoice_capture_reviews where id=any(p_reviews) and state not in ('confirmed','linked','rejected')) then 'review' else 'complete' end,
  receipt=jsonb_build_object('version','gmail-capture-v1','reviews',p_reviews,'gaps',p_gaps,'state',p_state),
  last_error_code=case when cardinality(p_gaps)>0 then 'invalid_source' end,
  lease_token=null,lease_until=null,completed_at=clock_timestamp() where id=i.id;
end $$;
revoke all on function public.gmail_finish_capture_v1(uuid,uuid,uuid,uuid[],text[],text) from public,anon,authenticated,service_role;
grant execute on function public.gmail_finish_capture_v1(uuid,uuid,uuid,uuid[],text[],text) to service_role;

-- The entire source namespace is protected even between upload and draft commit.
-- No authenticated caller may replace/delete retained worker evidence directly.
create policy source_invoice_storage_read on storage.objects as restrictive for select to authenticated
 using(bucket_id<>'invoices' or name not like 'org/%/source/%' or
  ((storage.foldername(name))[2]=public.current_organization_id()::text and public.is_owner_or_manager() and public.role_has_capability(auth.uid(),'invoice.confirm')));
create policy source_invoice_storage_insert on storage.objects as restrictive for insert to authenticated
 with check(bucket_id<>'invoices' or name not like 'org/%/source/%');
create policy source_invoice_storage_update on storage.objects as restrictive for update to authenticated
 using(bucket_id<>'invoices' or name not like 'org/%/source/%') with check(bucket_id<>'invoices' or name not like 'org/%/source/%');
create policy source_invoice_storage_delete on storage.objects as restrictive for delete to authenticated
 using(bucket_id<>'invoices' or name not like 'org/%/source/%');
create or replace function public.invoice_capture_source_protected_v1(p_org uuid,p_path text) returns boolean
language sql stable security definer set search_path='' as $$
 select p_path like 'org/'||p_org||'/source/%' or exists(select 1 from public.invoice_capture_reviews where organization_id=p_org and source_path=p_path)
$$;
create or replace function public.invoice_capture_source_allowed_v1(p_path text) returns boolean
language sql stable security definer set search_path='' as $$
 select (p_path not like 'org/%/source/%' and not exists(select 1 from public.invoice_capture_reviews where source_path=p_path and organization_id=public.current_organization_id()))
  or (p_path like 'org/'||public.current_organization_id()||'/%' and public.is_owner_or_manager() and public.role_has_capability(auth.uid(),'invoice.confirm'))
$$;

-- Runs inside the existing capture-confirmation transaction: a direct API call
-- or privileged worker cannot bypass current source rights and operator review.
create function public.source_invoice_review_guard_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare p public.source_document_parts; c public.source_connections;
begin
 select * into p from public.source_document_parts where review_id=old.id;
 if not found then return new; end if;
 perform public.invoice_capture_assert_access_v1();
 select * into strict c from public.source_connections where id=p.connection_id for update;
 if not c.own_analytics or c.organization_id<>public.current_organization_id()
  or c.status not in ('active','paused','needs_reauth') then
  raise exception 'forbidden: Current source rights required' using errcode='42501'; end if;
 if new.state in ('confirmed','linked','rejected') then
  -- Source decision evidence commits or rolls back with the existing financial
  -- transaction. It never posts stock or marks an invoice paid.
  update public.source_intake set receipt=jsonb_set(receipt,'{decisions}',coalesce(receipt->'decisions','{}')||jsonb_build_object(new.id::text,new.state))
   where connection_id=c.id and receipt->'reviews' ? new.id::text;
 end if;
 return new;
end $$;
revoke all on function public.source_invoice_review_guard_v1() from public,anon,authenticated,service_role;
create trigger source_invoice_review_guard before update on public.invoice_capture_reviews
 for each row execute function public.source_invoice_review_guard_v1();

create function public.source_invoice_capture_insert_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.source_path like 'org/%/source/%' and auth.role() is distinct from 'service_role' then
  raise exception 'forbidden: Source drafts must use the protected worker' using errcode='42501'; end if;
 return new;
end $$;
revoke all on function public.source_invoice_capture_insert_v1() from public,anon,authenticated,service_role;
create trigger source_invoice_capture_insert before insert on public.invoice_capture_reviews
 for each row execute function public.source_invoice_capture_insert_v1();

-- The older P05 RPC is callable directly. Enforce the same boundary there,
-- including attempts to reuse the retained path with a different invoice ID.
create function public.source_invoice_decision_guard_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare path text; p public.source_document_parts; c public.source_connections;
begin
 select file_url into path from public.invoices where id=new.invoice_id;
 if path not like 'org/%/source/%' or path is null then return new; end if;
 perform public.invoice_capture_assert_access_v1();
 select * into p from public.source_document_parts where source_path=path and review_id=new.invoice_id;
 if not found then raise exception 'forbidden: Source review identity required' using errcode='42501'; end if;
 select * into strict c from public.source_connections where id=p.connection_id for update;
 if not c.own_analytics or c.organization_id<>public.current_organization_id() or c.status not in ('active','paused','needs_reauth')
  or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   join public.role_capabilities rc on rc.role=u.role and rc.capability='invoice.confirm' and rc.granted
   where u.id=c.operator_id and u.organization_id=c.organization_id and u.removed_at is null and o.deleted_at is null and u.role in ('owner','manager')) then
  raise exception 'forbidden: Current source rights required' using errcode='42501'; end if;
 update public.source_intake i set receipt=jsonb_set(receipt,'{decisions}',coalesce(receipt->'decisions','{}')||jsonb_build_object(new.invoice_id::text,new.state)),
  state=case when coalesce(jsonb_array_length(receipt->'gaps'),0)=0 and new.state in ('confirmed','linked','rejected') and not exists(
   select 1 from jsonb_array_elements_text(i.receipt->'reviews') id
   where id<>new.invoice_id::text and not exists(select 1 from public.invoice_purchase_reviews r where r.invoice_id=id::uuid and r.state in ('confirmed','linked','rejected')))
   then 'complete' else state end
  where connection_id=c.id and receipt->'reviews' ? new.invoice_id::text;
 return new;
end $$;
revoke all on function public.source_invoice_decision_guard_v1() from public,anon,authenticated,service_role;
create trigger source_invoice_decision_guard before insert or update on public.invoice_purchase_reviews
 for each row execute function public.source_invoice_decision_guard_v1();

create or replace function public.gmail_due_sources_v1() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'service_role' then raise exception 'forbidden: Source worker required' using errcode='42501'; end if;
 return coalesce((select jsonb_agg(q.id order by q.next_poll_at,q.id) from
  (select c.id,c.next_poll_at from public.source_connections c join public.users u on u.id=c.operator_id and u.organization_id=c.organization_id
   join public.organizations o on o.id=c.organization_id
   where c.provider='gmail' and c.status='active' and c.own_analytics and c.consent->>'version'='gmail-consent-v1'
    and ((c.next_poll_at<=clock_timestamp() and c.poll_attempts<5) or exists(select 1 from public.source_intake i where i.connection_id=c.id and i.attempts<5
     and ((i.state='pending' and i.retry_at<=clock_timestamp()) or (i.state='processing' and i.lease_until<=clock_timestamp()))))
    and (c.lease_until is null or c.lease_until<=clock_timestamp()) and u.role in ('owner','manager') and u.removed_at is null and o.deleted_at is null
    and exists(select 1 from public.role_capabilities where role=u.role and capability='invoice.confirm' and granted)
    and exists(select 1 from public.source_credentials where connection_id=c.id)
   order by c.next_poll_at,c.id limit 10) q),'[]'::jsonb);
end $$;
commit;

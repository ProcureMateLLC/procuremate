-- Operator-only progress ledger. No erasure, worker, schedule or new user API.
-- Reversal: revoke the two functions; drop only after retained cases are handled.
-- New table/index only; existing rows are untouched. Short lock/statement limits.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.account_deletion_cases (
  id uuid primary key,
  -- Intentionally no FK: this proof must survive Auth/request cascade deletion.
  user_id uuid not null unique,
  requested_at timestamptz not null,
  manifest_sha256 text not null check (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  operator_ref text not null check (operator_ref ~ '^[a-zA-Z0-9_/-]{1,100}$'),
  retain_until timestamptz not null,
  completed_steps integer not null default 0 check (completed_steps between 0 and 7),
  evidence jsonb not null default '{}'::jsonb,
  status text not null default 'processing' check (status in ('processing', 'completed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint deletion_case_completion check (
    (completed_steps = 7 and status = 'completed' and completed_at is not null) or
    (completed_steps < 7 and status = 'processing' and completed_at is null)
  )
);
alter table public.account_deletion_cases enable row level security;
revoke all on public.account_deletion_cases from public, anon, authenticated, service_role;
grant select on public.account_deletion_cases to service_role;
create policy deletion_case_operator_read on public.account_deletion_cases
  for select to service_role using (true);
comment on table public.account_deletion_cases is
  'Restricted operator evidence references only; no email, tokens, file contents or raw personal-data manifest. Retention must be explicitly approved. No automatic erasure.';

create function public.claim_account_deletion(
  p_case_id uuid, p_user_id uuid, p_requested_at timestamptz,
  p_manifest_sha256 text, p_operator_ref text, p_retain_until timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_case public.account_deletion_cases;
begin
  if p_case_id is null or p_user_id is null or p_requested_at is null or
     p_manifest_sha256 is null or p_manifest_sha256 !~ '^[a-f0-9]{64}$' or
     p_operator_ref is null or p_operator_ref !~ '^[a-zA-Z0-9_/-]{1,100}$' or
     p_retain_until is null or p_retain_until <= now() then
    raise exception 'invalid: case, request, manifest, operator and approved retention are required';
  end if;
  -- Also permits recovery after Auth erasure lost its response. Never interprets
  -- a missing Auth row/request alone as permission to create a new case.
  select * into v_case from public.account_deletion_cases where id = p_case_id for update;
  if found then
    if v_case.user_id is distinct from p_user_id or
       v_case.requested_at is distinct from p_requested_at or
       v_case.manifest_sha256 is distinct from p_manifest_sha256 or
       v_case.operator_ref is distinct from p_operator_ref or
       v_case.retain_until is distinct from p_retain_until then
      raise exception 'conflict: case identity or approved manifest changed';
    end if;
    return to_jsonb(v_case);
  end if;
  -- Same lock and ordering as manage_own_account_deletion: cancellation and
  -- a first claim cannot both win. No network calls occur while holding it.
  perform 1 from auth.users where id = p_user_id for update;
  if not found then raise exception 'conflict: an exact pending request is required'; end if;
  -- A concurrent retry may have created this case while waiting for Auth.
  select * into v_case from public.account_deletion_cases where id = p_case_id;
  if found then
    if v_case.user_id is distinct from p_user_id or
       v_case.requested_at is distinct from p_requested_at or
       v_case.manifest_sha256 is distinct from p_manifest_sha256 or
       v_case.operator_ref is distinct from p_operator_ref or
       v_case.retain_until is distinct from p_retain_until then
      raise exception 'conflict: case identity or approved manifest changed';
    end if;
    return to_jsonb(v_case);
  end if;
  update public.account_deletion_requests set status = 'processing', updated_at = now()
    where user_id = p_user_id and status = 'pending' and requested_at = p_requested_at;
  if not found then raise exception 'conflict: an exact pending request is required'; end if;
  insert into public.account_deletion_cases(id, user_id, requested_at, manifest_sha256, operator_ref, retain_until)
    values(p_case_id, p_user_id, p_requested_at, p_manifest_sha256, p_operator_ref, p_retain_until)
    returning * into v_case;
  return to_jsonb(v_case);
end;
$$;
revoke all on function public.claim_account_deletion(uuid,uuid,timestamptz,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.claim_account_deletion(uuid,uuid,timestamptz,text,text,timestamptz) to service_role;

create function public.record_account_deletion_step(
  p_case_id uuid, p_step text, p_evidence_ref text, p_operator_ref text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_case public.account_deletion_cases;
  v_position integer := array_position(array['ownership_billing','provider_revocation','personal_files',
    'personal_fields','auth_erasure','verification','completion_notice'], p_step);
begin
  if p_case_id is null or v_position is null or
     p_evidence_ref is null or p_evidence_ref !~ '^[a-zA-Z0-9_/-]{1,200}$' or
     p_operator_ref is null or p_operator_ref !~ '^[a-zA-Z0-9_/-]{1,100}$' then
    raise exception 'invalid: known step and restricted evidence and operator references are required';
  end if;
  select * into v_case from public.account_deletion_cases where id = p_case_id for update;
  if not found then raise exception 'not_found: deletion case'; end if;
  if v_position <= v_case.completed_steps then
    if v_case.evidence -> p_step ->> 'reference' is distinct from p_evidence_ref then
      raise exception 'conflict: recorded evidence cannot be replaced';
    end if;
    return to_jsonb(v_case);
  end if;
  if v_position <> v_case.completed_steps + 1 then
    raise exception 'conflict: complete the preceding steps first';
  end if;
  if v_position >= 5 and exists(select 1 from auth.users where id = v_case.user_id) then
    raise exception 'conflict: the Auth identity still exists';
  end if;
  if v_position < 5 and not exists(select 1 from public.account_deletion_requests
    where user_id = v_case.user_id and requested_at = v_case.requested_at and status = 'processing') then
    raise exception 'conflict: the claimed request is no longer present';
  end if;
  update public.account_deletion_cases set
    completed_steps = v_position,
    evidence = evidence || jsonb_build_object(p_step, jsonb_build_object(
      'reference', p_evidence_ref, 'operator', p_operator_ref, 'at', now())),
    status = case when v_position = 7 then 'completed' else 'processing' end,
    completed_at = case when v_position = 7 then now() else null end,
    updated_at = now()
    where id = p_case_id returning * into v_case;
  return to_jsonb(v_case);
end;
$$;
revoke all on function public.record_account_deletion_step(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.record_account_deletion_step(uuid,text,text,text) to service_role;
commit;

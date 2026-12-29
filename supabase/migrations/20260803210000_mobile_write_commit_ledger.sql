-- One durable replay ledger for handheld write commands.
--
-- Why this exists. Until now the only replay protection on the mobile write
-- routes was `lib/api/idempotency.ts` — an Upstash Redis cache whose own
-- docstring says every helper is a no-op when Redis is unconfigured. That is an
-- acceptable guard for re-running a *paid vision call*, which is what it was
-- written for. It is not an acceptable guard for moving stock: a handheld on a
-- flaky link retries, the response was merely lost, and `apply_transfer` happily
-- writes a SECOND transfer and moves the quantity twice. Nothing in the RPC
-- notices, because a transfer has no state machine to replay against.
--
-- The recommendation lifecycle does not have this problem and deliberately does
-- not use this ledger: `rec_lifecycle_mark_purchased` is a conditional
-- `update ... where status = 'accepted'`, so a replay simply matches no row and
-- the caller reads the already-advanced status back. Guarding it here too would
-- be a second mechanism for a property it already has. Extend, don't fork.
--
-- Scope. Deliberately ONE table for every command that needs a durable key
-- rather than a table per domain, so transfer, receiving check-in and invoice
-- approval share exactly one replay mechanism and one set of guarantees.
-- `scan_commits` (20260803140000) predates this and keeps its own table because
-- it carries domain columns (room, line count) that the ledger has no business
-- knowing.

-- ---------------------------------------------------------------------------
-- The ledger.
-- ---------------------------------------------------------------------------
create table if not exists public.mobile_write_commits (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  command         text not null,
  request_id      text not null,
  committed_by    uuid not null references auth.users (id),
  receipt         jsonb,
  created_at      timestamptz not null default now(),
  completed_at    timestamptz,
  -- An allowlist, not documentation: `mobile_write_claim` is reachable with a
  -- tenant token, so without this a caller could mint ledger rows under any
  -- command name it liked.
  constraint mobile_write_commits_command_known check (
    command in ('internal_transfer', 'receiving_check_in', 'invoice_approval')
  ),
  constraint mobile_write_commits_request_id_shape check (
    btrim(request_id) <> '' and length(request_id) <= 200
  )
);

-- The whole point of the table. A retry blocks on this index rather than
-- applying a second time.
create unique index if not exists mobile_write_commits_org_command_request_key
  on public.mobile_write_commits (organization_id, command, request_id);
create index if not exists mobile_write_commits_org_created_idx
  on public.mobile_write_commits (organization_id, created_at desc);

alter table public.mobile_write_commits enable row level security;

-- Readable within the tenant, never writable directly: only the SECURITY DEFINER
-- helpers below insert, so a receipt cannot be forged or a key burned by a
-- tenant token to block someone else's write.
drop policy if exists mobile_write_commits_select_own_org on public.mobile_write_commits;
create policy mobile_write_commits_select_own_org on public.mobile_write_commits
  for select using (organization_id = public.current_organization_id());

revoke all on table public.mobile_write_commits from anon, authenticated;
grant select on table public.mobile_write_commits to authenticated;

-- ---------------------------------------------------------------------------
-- Claim / complete.
--
-- Ordering matters and is the opposite of the obvious one. The naive shape is
-- "select the ledger, and if absent do the work then insert". Two concurrent
-- retries both miss that select, both do the work, and only the loser trips the
-- unique index — after it has already written. Claiming FIRST inverts it: the
-- unique index is taken before any stock moves, so the loser blocks on the
-- index, sees the winner's committed receipt, and returns it without ever
-- touching inventory.
--
-- Returns the claim id when this caller owns the key, or null when the command
-- was already committed by someone else.
-- ---------------------------------------------------------------------------
create or replace function public.mobile_write_claim(
  p_command    text,
  p_request_id text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org   uuid := public.current_organization_id();
  v_actor uuid := auth.uid();
  v_id    uuid;
begin
  if v_org is null then
    raise exception 'forbidden: organization';
  end if;
  if p_request_id is null or btrim(p_request_id) = '' then
    raise exception 'invalid: request identity is required';
  end if;
  if length(p_request_id) > 200 then
    raise exception 'invalid: request identity is too long';
  end if;

  -- `do nothing` rather than `do update`: the existing row belongs to whoever
  -- claimed it and must not be overwritten. A concurrent uncommitted claim makes
  -- this statement block until that transaction ends, which is exactly the
  -- serialization we want.
  insert into public.mobile_write_commits
    (organization_id, command, request_id, committed_by)
  values
    (v_org, p_command, p_request_id, v_actor)
  on conflict (organization_id, command, request_id) do nothing
  returning id into v_id;

  return v_id;
end;
$$;

-- The receipt a previous commit stored under this key.
create or replace function public.mobile_write_receipt(
  p_command    text,
  p_request_id text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org     uuid := public.current_organization_id();
  v_receipt jsonb;
begin
  if v_org is null then
    raise exception 'forbidden: organization';
  end if;

  select receipt into v_receipt
    from public.mobile_write_commits
   where organization_id = v_org
     and command = p_command
     and request_id = p_request_id;

  -- A claimed-but-incomplete row is only reachable if a previous caller crashed
  -- between claim and complete, which cannot happen inside one transaction. Fail
  -- retryably rather than hand back a null receipt as if it were success.
  if v_receipt is null then
    raise exception 'conflict: command in flight, please retry';
  end if;
  return v_receipt;
end;
$$;

-- Store the receipt for a claim this caller owns.
--
-- Deliberately narrow, because unlike the transfer path — where the claim and
-- the write are both inside one SECURITY DEFINER function — the receiving
-- check-in drives this trio from application code with a tenant token. Scoping
-- to the claimant's OWN, still-open claim means the widest thing a signed-in
-- user can do is finish a claim they made, which is the thing they were about to
-- do anyway. They cannot complete a colleague's in-flight claim with a forged
-- receipt, and they cannot overwrite a receipt that already exists.
create or replace function public.mobile_write_complete(
  p_claim   uuid,
  p_receipt jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
begin
  update public.mobile_write_commits
     set receipt = p_receipt,
         completed_at = now()
   where id = p_claim
     and organization_id = v_org
     and committed_by = auth.uid()
     and completed_at is null;
  if not found then
    raise exception 'not found: write claim';
  end if;
end;
$$;

revoke execute on function public.mobile_write_claim(text, text) from public, anon;
revoke execute on function public.mobile_write_receipt(text, text) from public, anon;
revoke execute on function public.mobile_write_complete(uuid, jsonb) from public, anon;
grant execute on function public.mobile_write_claim(text, text) to authenticated;
grant execute on function public.mobile_write_receipt(text, text) to authenticated;
grant execute on function public.mobile_write_complete(uuid, jsonb) to authenticated;

comment on table public.mobile_write_commits is
  'Durable replay ledger for handheld write commands. Claimed before the write, so a retry returns the original receipt instead of applying twice.';

-- ---------------------------------------------------------------------------
-- Internal transfer, made replay-safe.
--
-- A thin wrapper over `apply_transfer` rather than a second transfer
-- implementation: the row locking, cross-building rule, race-safe destination
-- find-or-create and PM-192 empty-row cleanup all stay in the one place they
-- already live (20260722120100). This adds durability of the request key and
-- nothing else.
-- ---------------------------------------------------------------------------
create or replace function public.apply_transfer_idempotent(
  p_from_item  uuid,
  p_to_room_id uuid,
  p_quantity   integer,
  p_request_id text,
  p_source     public.transfer_source_t default 'manual',
  p_confidence numeric default null,
  p_notes      text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claim   uuid;
  v_receipt jsonb;
begin
  -- Claim before any write. If the key is already spent this returns null and we
  -- hand back the original receipt without moving a single unit.
  v_claim := public.mobile_write_claim('internal_transfer', p_request_id);
  if v_claim is null then
    return public.mobile_write_receipt('internal_transfer', p_request_id)
           || jsonb_build_object('replayed', true);
  end if;

  -- Capability, tenancy, sufficiency and the move itself are all apply_transfer's
  -- job. It raises on refusal, which aborts this transaction and releases the
  -- claim with it, so a refused attempt does not burn the request key.
  v_receipt := public.apply_transfer(
    p_from_item,
    p_to_room_id,
    p_quantity,
    p_source,
    p_confidence,
    p_notes
  );

  perform public.mobile_write_complete(v_claim, v_receipt);
  return v_receipt || jsonb_build_object('replayed', false);
end;
$$;

revoke execute on function public.apply_transfer_idempotent(
  uuid, uuid, integer, text, public.transfer_source_t, numeric, text
) from public, anon;
grant execute on function public.apply_transfer_idempotent(
  uuid, uuid, integer, text, public.transfer_source_t, numeric, text
) to authenticated;

comment on function public.apply_transfer_idempotent(
  uuid, uuid, integer, text, public.transfer_source_t, numeric, text
) is
  'Internal transfer with a durable request key. A retry returns the original receipt instead of moving stock twice.';

notify pgrst, 'reload schema';

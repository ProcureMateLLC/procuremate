-- 20260709174748_guest_tos_acknowledgments.sql
-- PM-298: durable ledger of QR-code guests' Terms-of-Service acknowledgments.
--
-- A room-QR guest is unauthenticated (no users row) and there can be many, so
-- their TOS acceptance can't use the single-value org_settings model the admin
-- monitoring-notice ack uses — it needs a per-event ledger. Rows are written
-- ONLY by the service role from /api/room-qr/start (mirroring room_qr_add_item /
-- room_qr_move_item): org + room are server-resolved from the token (not client
-- input), while submitter_name is the guest's self-asserted name from the gate
-- (recorded as-is; there is no identity to verify for an anonymous guest).
--
-- RECONCILIATION: applied to prod 2026-07-09 via MCP (schema_migrations name
-- `guest_tos_acknowledgments`, version 20260709174748) but the .sql was never
-- committed — the compliance branch was squash-merged and dropped its migration
-- files. This file recreates the objects EXACTLY as they exist in prod (verified
-- by introspection) so a fresh `db reset` / CI migration-check reproduces prod.
-- Idempotent (IF NOT EXISTS / OR REPLACE / DROP POLICY IF EXISTS) — a no-op
-- against prod, which already has these objects.

create table if not exists public.guest_tos_acknowledgments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  room_id uuid references public.rooms (id) on delete set null,
  submitter_name text not null,
  tos_version integer not null,
  accepted_at timestamptz not null default now()
);

create index if not exists guest_tos_acknowledgments_org_idx
  on public.guest_tos_acknowledgments (organization_id, accepted_at desc);

alter table public.guest_tos_acknowledgments enable row level security;

-- Org members may read their own org's acknowledgments (audit surface). No one
-- writes directly — inserts flow through record_guest_tos_ack (service role).
drop policy if exists guest_tos_ack_select on public.guest_tos_acknowledgments;
create policy guest_tos_ack_select on public.guest_tos_acknowledgments
  for select to authenticated
  using (organization_id = public.current_organization_id());

grant select on public.guest_tos_acknowledgments to authenticated;

create or replace function public.record_guest_tos_ack(
  p_org uuid,
  p_room_id uuid,
  p_submitter text,
  p_version integer
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if coalesce(btrim(p_submitter), '') = '' then
    raise exception 'invalid: submitter required';
  end if;
  if p_org is null or p_version is null then
    raise exception 'invalid: org and version required';
  end if;
  insert into public.guest_tos_acknowledgments
    (organization_id, room_id, submitter_name, tos_version)
  values (p_org, p_room_id, btrim(p_submitter), p_version);
end $$;

revoke all on function public.record_guest_tos_ack(uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.record_guest_tos_ack(uuid, uuid, text, integer) to service_role;

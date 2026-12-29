-- 0088: Camera Auto-Connect — on-site agents + inference results + ported gate.
--
-- Slice 3 (Stage A, additive + backward-compatible). Introduces the new
-- ingestion model for the on-site agent re-pivot WITHOUT touching the legacy
-- camera_events / accept_vision_detection path (retired later, on merge, in
-- Stage C once the dependent code is removed). Idempotent on purpose: applied
-- out-of-band via MCP and again by the db-migrations workflow on merge.
--
-- The valuable, must-not-lose behavior from #79 (migrations 0052 -> 0067) — the
-- confidence-tier -> auto-write-vs-review gate — is PORTED onto inference_results
-- as apply_inference_result(), preserving every observable invariant:
--   * three-tier per-delta gate (high -> auto-apply, user_confirmed -> apply,
--     else -> needs_review with the below-threshold deltas persisted for the UI),
--   * per-org vision.confidence_high_threshold,
--   * idempotency (a redelivered result never double-applies; keyed on
--     inventory_changes.inference_result_id),
--   * service-role (agent ingest) vs human (reviewer) branch.
-- Divergence: rather than reuse apply_inventory_change_v2 (whose proof checks are
-- hard-wired to camera_events), this RPC does its own org/capability/threshold/
-- soft-remove checks and writes via the service-safe apply_inventory_change(),
-- capturing the returned change id to set the idempotency link.

-- ---------- agents ----------------------------------------------------------
create table if not exists public.agents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text,
  pairing_code text unique,
  pairing_expires_at timestamptz,
  token_hash text,                 -- hashed long-lived agent token; raw token never stored
  public_key text,                 -- agent pubkey for E2E credential relay (Slice 4)
  status text not null default 'unpaired',  -- unpaired|online|offline
  agent_version text,
  last_heartbeat_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.agents enable row level security;

drop policy if exists agents_select on public.agents;
create policy agents_select on public.agents for select to authenticated
  using (organization_id = current_organization_id());
drop policy if exists agents_update on public.agents;
create policy agents_update on public.agents for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
-- INSERT/DELETE intentionally have no authenticated policy: agents are created
-- and removed through the service-role pairing path only.

-- ---------- inference_results ----------------------------------------------
create table if not exists public.inference_results (
  id uuid primary key default gen_random_uuid(),
  camera_id uuid not null references public.cameras(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_ref uuid references public.agents(id) on delete set null,
  captured_at timestamptz not null,
  workflow_id text,
  detections jsonb not null default '[]'::jsonb,   -- raw model detections (§3.7)
  summary jsonb not null default '{}'::jsonb,       -- opaque, workflow-agnostic
  deltas jsonb not null default '[]'::jsonb,        -- per-item {inventory_item_id,quantity,confidence,user_confirmed}
  thumbnail_url text,
  status text not null default 'pending',           -- pending|approved|needs_review
  pending_deltas jsonb,                             -- below-threshold subset for the review UI
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists inference_results_camera_captured_idx
  on public.inference_results (camera_id, captured_at desc);

alter table public.inference_results enable row level security;

drop policy if exists inference_results_select on public.inference_results;
create policy inference_results_select on public.inference_results for select to authenticated
  using (organization_id = current_organization_id());
drop policy if exists inference_results_update on public.inference_results;
create policy inference_results_update on public.inference_results for update to authenticated
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
-- INSERT/DELETE: service-role ingest only (no authenticated policy).

-- ---------- extend existing tables (additive) -------------------------------
alter table public.cameras
  add column if not exists agent_ref uuid references public.agents(id) on delete set null,
  add column if not exists source text not null default 'camera',          -- camera|nvr_channel
  add column if not exists needs_credentials boolean not null default true;

alter table public.inventory_changes
  add column if not exists inference_result_id uuid references public.inference_results(id) on delete set null;

create index if not exists inventory_changes_inference_result_idx
  on public.inventory_changes (inference_result_id);

-- ---------- ported confidence-gate -----------------------------------------
-- apply_inventory_change is the low-level writer; make the dependency explicit
-- for the service-role ingest path (Supabase service_role is superuser, but the
-- grant should not rely on that).
grant execute on function public.apply_inventory_change(uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid) to service_role;

create or replace function public.apply_inference_result(p_result uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_is_service boolean := auth.role() = 'service_role';
  v_org uuid;
  v_status_existing text;
  v_high numeric;
  v_status text := 'approved';
  v_deltas jsonb;
  v_d jsonb;
  v_item uuid;
  v_qty integer;
  v_conf numeric;
  v_user_conf boolean;
  v_pending jsonb := '[]'::jsonb;
  v_change uuid;
  v_removed timestamptz;
begin
  if v_is_service then
    -- Machine ingest (agent). No auth.uid(): resolve org from the result row.
    select organization_id, deltas, status into v_org, v_deltas, v_status_existing
      from inference_results where id = p_result;
    if v_org is null then
      raise exception 'not found: inference result';
    end if;
  else
    v_org := current_organization_id();
    if role_has_capability(auth.uid(), 'vision.accept') is not true then
      raise exception 'forbidden: capability';
    end if;
    select deltas, status into v_deltas, v_status_existing
      from inference_results where id = p_result and organization_id = v_org;
    if not found then
      raise exception 'forbidden: result not in org';
    end if;
  end if;

  -- Idempotency: a result is gated exactly once. Once it leaves 'pending'
  -- (approved or needs_review), any repeat call — agent at-least-once redelivery
  -- or a double-invoke — no-ops, so it can never double-apply inventory or
  -- clobber a reviewer's edited pending_deltas. Human approval of needs_review
  -- items is a separate action that does NOT re-run this gate.
  if v_status_existing is distinct from 'pending'
     or exists (select 1 from inventory_changes where inference_result_id = p_result) then
    return;
  end if;

  v_high := (org_setting(v_org, 'vision.confidence_high_threshold') #>> '{}')::numeric;

  for v_d in select * from jsonb_array_elements(coalesce(v_deltas, '[]'::jsonb))
  loop
    -- Parse each delta in its own subtransaction: a malformed delta (bad uuid,
    -- non-integer quantity, etc.) routes to review instead of aborting — and
    -- rolling back — the entire batch (the agent supplies this data).
    begin
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty  := nullif(v_d->>'quantity', '')::integer;
      v_conf := coalesce((v_d->>'confidence')::numeric, 0);
      v_user_conf := coalesce((v_d->>'user_confirmed')::boolean, false);
    exception when others then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end;

    -- Unmapped class or a missing/zero quantity can't auto-apply -> review.
    if v_item is null or v_qty is null or v_qty = 0 then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    -- The item must exist in THIS org and not be soft-removed. A cross-org /
    -- deleted / removed item routes to review rather than letting
    -- apply_inventory_change raise and abort the whole batch.
    select removed_at into v_removed
      from inventory_items where id = v_item and organization_id = v_org;
    if not found or v_removed is not null then
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
      continue;
    end if;

    if v_conf >= v_high then
      begin
        v_change := apply_inventory_change(
          v_org, v_item, v_qty, 'camera', null::uuid,
          jsonb_build_object('kind', 'vision_high', 'inference_result_id', p_result)::text,
          null
        );
        update inventory_changes set inference_result_id = p_result where id = v_change;
      exception when others then
        v_status := 'needs_review';
        v_pending := v_pending || v_d;
      end;
    elsif v_user_conf then
      begin
        v_change := apply_inventory_change(
          v_org, v_item, v_qty, 'camera', null::uuid,
          jsonb_build_object('kind', 'vision_verified', 'inference_result_id', p_result)::text,
          case when v_is_service then null else auth.uid() end
        );
        update inventory_changes set inference_result_id = p_result where id = v_change;
      exception when others then
        v_status := 'needs_review';
        v_pending := v_pending || v_d;
      end;
    else
      v_status := 'needs_review';
      v_pending := v_pending || v_d;
    end if;
  end loop;

  update inference_results
     set status = v_status,
         pending_deltas = case when v_status = 'needs_review' then v_pending else null end,
         reviewed_by = case when v_is_service then reviewed_by else auth.uid() end,
         reviewed_at = case when v_is_service then reviewed_at else now() end
   where id = p_result;
end $$;

-- Postgres grants EXECUTE to PUBLIC by default; the gate must not be anon-callable
-- via /rest/v1/rpc (see 0037). Revoke, then grant only to the intended roles.
revoke execute on function public.apply_inference_result(uuid) from public, anon;
grant execute on function public.apply_inference_result(uuid) to authenticated, service_role;

notify pgrst, 'reload schema';

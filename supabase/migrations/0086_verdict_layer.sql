-- =============================================================================
-- 0086_verdict_layer — Verdict Layer & Price Intelligence (spec 04).
--
-- Adds a presentation/decision layer on top of the existing engine. Every number
-- stays deterministic (computed in TypeScript); the model only renders the
-- verdict_reason sentence, cached here. See:
--   docs/superpowers/specs/2026-06-08-verdict-layer-build-spec.md (spec 04 §3).
--
-- Design decisions (Phase 0 findings):
--   * No parallel price_history table. vendor_prices (0015) IS the timestamped
--     per-(item,vendor) price cache/history the spec's price-context calculator
--     reads — spec §2 constraint "Extend, never duplicate" forbids a duplicate.
--     Landed unit cost is derived as unit_price + shipping/pack_size in TS.
--   * verdict is a CHECK-constrained text column (not a pg enum) per spec §3.1, so
--     new values never require a type migration.
--   * Writes go only through a service-role RPC (engine_set_verdict), mirroring
--     engine_update_rec_urgency — recommendations RLS blocks all direct writes.
-- =============================================================================

-- ─── 1. recommendations — ALTER (add verdict columns) ──────────────────────

alter table recommendations
  add column verdict text not null default 'WAIT'
    check (verdict in ('BUY_NOW','BUY_SOON','WAIT',
                       'SUBSTITUTE_RECOMMENDED','MANUAL_REVIEW_REQUIRED')),
  add column substitute_tier text
    check (substitute_tier in ('EXACT','APPROVED','RISKY')),
  add column price_context jsonb,        -- shape in spec §3.3 / PriceContext type
  add column verdict_reason text,        -- one-line LLM string, cached
  add column verdict_computed_at timestamptz;

comment on column recommendations.verdict is
  'Deterministic decision label resolved from engine state (spec 04 §4.2). '
  'Defaults to WAIT until a verdict sweep computes it.';
comment on column recommendations.price_context is
  'GOOD/FAIR/BAD price label + baseline math (spec 04 §3.3). Null = no price pill.';

-- Feed sectioning + "Needs attention" queries filter by verdict on active recs.
create index recommendations_verdict_idx
  on recommendations(organization_id, verdict)
  where status = 'active';

-- ─── 2. engine_set_verdict — service-role writer for the verdict layer ──────
-- Mirrors engine_update_rec_urgency: service-role only, p_org-scoped, no
-- current_organization_id() (service role has none). The rec must belong to
-- p_org — a cross-org id is silently a no-op (the WHERE filters it out).

create or replace function public.engine_set_verdict(
  p_org             uuid,
  p_rec             uuid,
  p_verdict         text,
  p_substitute_tier text,
  p_price_context   jsonb,
  p_verdict_reason  text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update recommendations
     set verdict             = p_verdict,
         substitute_tier     = p_substitute_tier,
         price_context       = p_price_context,
         verdict_reason      = p_verdict_reason,
         verdict_computed_at = now(),
         updated_at          = now()
   where id              = p_rec
     and organization_id = p_org
     and status          = 'active';
end;
$$;

revoke execute on function public.engine_set_verdict(uuid, uuid, text, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.engine_set_verdict(uuid, uuid, text, text, jsonb, text)
  to service_role;

-- ─── 3. price_history_for_item — trailing-window landed-cost points ─────────
-- Read-side helper backing the price-context baseline (spec §4.1). Returns
-- per-row landed UNIT cost (unit_price + shipping/pack_size) with the pack size
-- as the volume weight, over the window. Authenticated + org-guarded; the engine
-- sweep can also call it via service_role.

create or replace function public.price_history_for_item(
  p_org    uuid,
  p_item   uuid,
  p_since  timestamptz
)
returns table (
  unit_landed_cost numeric,
  pack_size        integer,
  source           text,
  observed_at      timestamptz,
  is_current       boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  -- Service role has no current_organization_id(); authenticated callers are
  -- pinned to their own org (defense in depth alongside RLS).
  if current_organization_id() is not null and current_organization_id() <> p_org then
    raise exception 'forbidden';
  end if;

  return query
    select (p.unit_price + p.shipping / greatest(p.pack_size, 1))::numeric,
           p.pack_size,
           p.source,
           p.quoted_at,
           p.is_current
      from public.vendor_prices p
     where p.organization_id   = p_org
       and p.inventory_item_id = p_item
       and p.quoted_at        >= p_since
     order by p.quoted_at desc;
end;
$$;

revoke execute on function public.price_history_for_item(uuid, uuid, timestamptz)
  from public, anon;
grant execute on function public.price_history_for_item(uuid, uuid, timestamptz)
  to authenticated, service_role;

notify pgrst, 'reload schema';

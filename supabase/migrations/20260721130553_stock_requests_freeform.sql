-- 20260721130553_stock_requests_freeform.sql
-- PM-366: let a room request a product ProcureMate does NOT yet track.
--
-- Until now every request line was hard-keyed to a catalog canonical_item_id
-- (stock_requests.canonical_item_id NOT NULL; room_qr_request_stock required a
-- non-null uuid validated against the org catalogue). A staff member needing
-- something new dead-ended: there was no id to send and no column to store the
-- typed name. That contradicts the product's "no dead ends" rule — capture the
-- ask and route it to a human, don't force inventory setup first.
--
-- The change is deliberately minimal and additive:
--   * canonical_item_id becomes NULLABLE — a freeform ask has no catalog id. The
--     name it carries lives in the existing display_name column (already NOT NULL).
--   * A CHECK makes the identity rule explicit: a request is named by EITHER a
--     catalog id OR a non-empty display_name. Every existing row has a
--     canonical_item_id (it was NOT NULL until now), so the constraint holds on
--     add with zero backfill.
--   * room_qr_request_stock (same signature) gains a freeform path: a null
--     canonical + a non-empty name writes a non-catalog request; a non-null
--     canonical keeps today's org-catalogue validation exactly.
--
-- receive_request is intentionally left untouched. A freeform ask matches no hub
-- stock (receive_request joins on canonical_item_id), so buildHubRun marks it
-- not-approvable and the UI never offers "approve" on it — the approver denies it or
-- buys instead. That's a UI convention, not a DB invariant (approve_request only
-- checks status = 'requested'); the real backstop is that even if a freeform ask
-- reached receive_request, the canonical join finds no source and raises
-- 'invalid: the hub has none of that on record to send'. Either way it never
-- auto-sources — the hub decides what a new item becomes.

-- ---------------------------------------------------------------------------
-- 1. Relax the catalog key: a freeform ask has no canonical id.
-- ---------------------------------------------------------------------------
alter table public.stock_requests alter column canonical_item_id drop not null;

comment on column public.stock_requests.canonical_item_id is
  'The catalog product this ask is for. NULL = a freeform / non-catalog request '
  '(PM-366); the typed name lives in display_name and the ask is handled by a '
  'human (deny / buy-instead), never auto-fulfilled from hub stock.';

-- ---------------------------------------------------------------------------
-- 2. Make the identity invariant explicit (satisfied by every existing row).
--    Drop-then-add so the migration is idempotent — it was first applied to prod
--    out-of-band via the MCP (ledger 20260721130553, this file's version), and a
--    re-run on a fresh DB or a `db push` must not error on an existing constraint.
-- ---------------------------------------------------------------------------
alter table public.stock_requests drop constraint if exists stock_requests_identity_check;
alter table public.stock_requests
  add constraint stock_requests_identity_check
    check (canonical_item_id is not null or btrim(coalesce(display_name, '')) <> '');

-- ---------------------------------------------------------------------------
-- 3. Freeform-aware writer. Same signature, so every caller is unchanged; a null
--    p_canonical_item_id + a name writes a non-catalog ask, a non-null one keeps
--    the org-catalogue check verbatim from 20260720120000.
-- ---------------------------------------------------------------------------
create or replace function public.room_qr_request_stock(
  p_org               uuid,
  p_room_id           uuid,
  p_canonical_item_id uuid,
  p_display_name      text,
  p_qty               integer,
  p_submitter         text
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id                    uuid;
  v_name                  text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_display               text := nullif(btrim(coalesce(p_display_name, '')), '');
  v_display_from_catalog  text;
  v_room_loc              uuid;
  v_hub                   uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;

  select location_id into v_room_loc
    from rooms
   where id = p_room_id and organization_id = p_org and qr_enabled = true;
  if not found then
    raise exception 'forbidden: room not found or QR disabled';
  end if;

  select hub_location_id into v_hub from organizations where id = p_org;  -- may be null
  -- Only meaningful when a hub is configured: a hub room can't ask its own hub.
  if v_hub is not null and v_room_loc is not distinct from v_hub then
    raise exception 'invalid: this room is in the hub building';
  end if;

  if p_canonical_item_id is not null then
    -- Catalog ask: validate against the ORG catalogue (any room, not removed) —
    -- "is this a real product this org tracks?" — preferring the requesting room's
    -- own name for the product, else any row in the org, as the display fallback
    -- when the caller sends none. Unchanged from 20260720120000.
    select display_name into v_display_from_catalog
      from inventory_items
     where organization_id = p_org
       and canonical_item_id = p_canonical_item_id and removed_at is null
     order by (room_id = p_room_id) desc, created_at
     limit 1;
    if v_display_from_catalog is null then
      raise exception 'invalid: that product is not in this organisation''s catalogue';
    end if;
    v_display := coalesce(v_display, v_display_from_catalog);
  else
    -- Freeform ask (PM-366): no catalog id, so a name is required. It is stored as
    -- given and decided by a human — it is never auto-sourced from hub stock.
    if v_display is null then
      raise exception 'invalid: a name is required to request a new item';
    end if;
  end if;

  insert into stock_requests
    (organization_id, room_id, canonical_item_id, display_name, quantity,
     requested_by_name, fulfilling_location_id, status)
    values (p_org, p_room_id, p_canonical_item_id, v_display,
            p_qty, v_name, v_hub, 'requested')
    returning id into v_id;
  return v_id;
end $$;

-- Service-role only, unchanged from the original definition.
revoke all on function public.room_qr_request_stock(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated;

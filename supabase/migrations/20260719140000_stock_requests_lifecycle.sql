-- 20260719140000_stock_requests_lifecycle.sql
-- PM-345 / PM-341: evolve the Slice-1 stock_requests table into the full
-- "satellites ask the hub" lifecycle, per the data-model handoff doc:
--
--   requested --approve--> approved --mark_sent--> in_transit --receive--> received
--       |
--       +--deny--> denied
--       +--cancel--> cancelled
--
-- deny and cancel are valid ONLY from `requested`; once approved the request can only
-- advance (mark_sent -> receive) — the box is committed.
--
-- Decisions baked in (from the doc + prod reality):
--  * We EVOLVE the existing stock_requests table, we do not add a parallel `requests`
--    table (the repo's "no duplicate system" rule). The table has 0 rows in prod, so
--    the status-domain change is free.
--  * A request NEVER moves stock itself. Counts change on RECEIPT (never on approval),
--    through the EXISTING transfer primitive (room_qr_move_item) — no second mover.
--  * The asker is a logged-out guest (grant seam); the approver is signed in. Guests can
--    ask, cancel, and confirm arrival; guests can NEVER approve or deny.
--  * Every state change re-checks the current state under a row lock, so a double-tap or
--    replay can't move twice.
--  * Requests route to the org's HUB building (organizations.hub_location_id) WHEN one is
--    configured; otherwise the ask is unrouted (NULL) and the source is resolved org-wide
--    at receipt — cross-building requests are hub-OPTIONAL. Approval is scoped to the
--    approver's home building (users.home_location_id); NULL home = org-wide (preserves
--    today's behavior — the migration locks nobody out).

-- ---------------------------------------------------------------------------
-- 1. Enums: the lifecycle status, and audit actions for the Timeline/audit log.
-- ---------------------------------------------------------------------------
do $$ begin
  if not exists (select 1 from pg_type where typname = 'request_status_t') then
    create type request_status_t as enum
      ('requested', 'approved', 'in_transit', 'received', 'denied', 'cancelled');
  end if;
end $$;

-- New audit actions. Added but not USED in this migration (the app's audit() helper
-- writes them at runtime), so they are safe to add here.
alter type audit_action_t add value if not exists 'request_created';
alter type audit_action_t add value if not exists 'request_approved';
alter type audit_action_t add value if not exists 'request_denied';
alter type audit_action_t add value if not exists 'request_cancelled';
alter type audit_action_t add value if not exists 'request_sent';
alter type audit_action_t add value if not exists 'request_received';

-- ---------------------------------------------------------------------------
-- 2. Two new location links: which building is the hub, where a person works.
-- ---------------------------------------------------------------------------
alter table public.organizations
  add column if not exists hub_location_id uuid references public.locations(id) on delete set null;
alter table public.users
  add column if not exists home_location_id uuid references public.locations(id) on delete set null;

comment on column public.organizations.hub_location_id is
  'The building satellite rooms ask for stock from. NULL = cross-building requests not set up yet.';
comment on column public.users.home_location_id is
  'The building this person works at; scopes request approval. NULL = can approve org-wide.';

-- ---------------------------------------------------------------------------
-- 3. Reshape stock_requests: status enum + rename fulfillment cols + lifecycle cols.
--    Safe because the table has 0 rows in prod.
-- ---------------------------------------------------------------------------
-- Drop the status-dependent partial index FIRST: its predicate `status = 'open'`
-- can't survive the column's retype to request_status_t ('open' isn't an enum label).
drop index if exists stock_requests_open_idx;
alter table public.stock_requests alter column status drop default;
alter table public.stock_requests drop constraint if exists stock_requests_status_check;
alter table public.stock_requests
  alter column status type request_status_t
  using (case status
           when 'open'     then 'requested'
           when 'sent'     then 'in_transit'
           when 'canceled' then 'cancelled'
           else 'requested'
         end)::request_status_t;
alter table public.stock_requests alter column status set default 'requested';

-- The transfer that fulfilled the request, and when it arrived. Renamed from the
-- Slice-1 fulfilled_* names to match the receipt-based lifecycle.
alter table public.stock_requests rename column fulfilled_by_transfer_id to transfer_id;
alter table public.stock_requests rename column fulfilled_at to received_at;

alter table public.stock_requests
  add column if not exists requested_by      uuid references public.users(id) on delete set null,
  add column if not exists note              text,
  add column if not exists batch_id          uuid,
  add column if not exists decided_by        uuid references public.users(id) on delete set null,
  add column if not exists decided_at        timestamptz,
  add column if not exists denial_reason     text,
  add column if not exists sent_by           uuid references public.users(id) on delete set null,
  add column if not exists sent_at           timestamptz,
  add column if not exists received_by       uuid references public.users(id) on delete set null,
  add column if not exists received_by_name  text,
  add column if not exists received_quantity integer,
  add column if not exists updated_at        timestamptz not null default now();

-- The hub building the ask is routed to. NULLABLE: cross-building requests are hub-
-- OPTIONAL — when no hub is configured the ask is unrouted (null) and the source is
-- resolved org-wide at receipt. Set at create time to organizations.hub_location_id.
alter table public.stock_requests
  add column if not exists fulfilling_location_id uuid references public.locations(id) on delete cascade;

-- Invariants that must hold at the database level, not just in the UI:
--  * a denial is impossible without a reason;
--  * a received request has a transfer behind it — unless nothing arrived (0 is legal);
--  * a partial/zero receipt records a non-negative amount.
alter table public.stock_requests
  add constraint stock_requests_denial_needs_reason
    check (status <> 'denied' or (denial_reason is not null and btrim(denial_reason) <> '')),
  add constraint stock_requests_received_has_transfer
    check (status <> 'received' or transfer_id is not null or received_quantity = 0),
  add constraint stock_requests_received_quantity_check
    check (received_quantity is null or received_quantity >= 0);

-- Indexes: the org's request list, the hub's inbox (both 'requested' and the in-flight
-- 'approved'/'in_transit' reads run on every hub load — one non-partial index serves
-- both), the room's history, and batch grouping.
drop index if exists stock_requests_org_idx;
create index if not exists stock_requests_org_status_idx
  on public.stock_requests (organization_id, status, created_at desc);
create index if not exists stock_requests_fulfilling_status_idx
  on public.stock_requests (fulfilling_location_id, status);
create index if not exists stock_requests_room_created_idx
  on public.stock_requests (room_id, created_at desc);
create index if not exists stock_requests_batch_idx
  on public.stock_requests (batch_id) where batch_id is not null;

-- ---------------------------------------------------------------------------
-- 4. Evolve the guest "ask" writer: route to the hub if one is configured (else
--    unrouted), write status 'requested'. Hub-OPTIONAL so an org with no hub set can
--    still ask (the pre-existing behaviour the app layer relies on).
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
  v_id       uuid;
  v_name     text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_display  text;
  v_room_loc uuid;
  v_hub      uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_qty is null or p_qty <= 0 then
    raise exception 'invalid: quantity must be positive';
  end if;
  if p_canonical_item_id is null then
    raise exception 'invalid: product required';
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

  select display_name into v_display
    from inventory_items
   where organization_id = p_org and room_id = p_room_id
     and canonical_item_id = p_canonical_item_id and removed_at is null
   order by created_at
   limit 1;
  if v_display is null then
    raise exception 'invalid: that product is not stocked in this room';
  end if;

  insert into stock_requests
    (organization_id, room_id, canonical_item_id, display_name, quantity,
     requested_by_name, fulfilling_location_id, status)
    values (p_org, p_room_id, p_canonical_item_id,
            coalesce(nullif(btrim(p_display_name), ''), v_display),
            p_qty, v_name, v_hub, 'requested')
    returning id into v_id;
  return v_id;
end $$;

revoke all on function public.room_qr_request_stock(uuid, uuid, uuid, text, integer, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Approval gate helper: may the current signed-in user act on this request?
--    Returns the caller's user id, or raises. Org must match; home building must
--    match the fulfilling building (or be NULL = org-wide). Staff included by design.
-- ---------------------------------------------------------------------------
create or replace function public.assert_can_decide_request(p_request stock_requests)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_caller uuid := auth.uid();
  v_org    uuid;
  v_home   uuid;
begin
  if v_caller is null then
    raise exception 'forbidden: sign in to act on a request';
  end if;
  select organization_id, home_location_id into v_org, v_home
    from users where id = v_caller and removed_at is null;
  if v_org is null then
    raise exception 'forbidden: no organization for caller';
  end if;
  if p_request.organization_id is distinct from v_org then
    -- Look identical to a missing request so a caller can't probe whether a given id
    -- exists in another org (the route maps 'not found' to a 404).
    raise exception 'not found: request';
  end if;
  -- Home-building scoping applies only when BOTH the home and the request's fulfilling
  -- building are known; an unrouted request (no hub) is org-wide.
  if v_home is not null and p_request.fulfilling_location_id is not null
     and v_home is distinct from p_request.fulfilling_location_id then
    raise exception 'forbidden: request is for another building';
  end if;
  return v_caller;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Lifecycle RPCs. Each locks the row and asserts the current state first.
-- ---------------------------------------------------------------------------

-- approve: requested -> approved (signed-in, gated).
create or replace function public.approve_request(p_request uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_req stock_requests; v_caller uuid;
begin
  select * into v_req from stock_requests where id = p_request for update;
  if not found then raise exception 'not found: request'; end if;
  v_caller := assert_can_decide_request(v_req);
  if v_req.status <> 'requested' then
    raise exception 'invalid: request is not open (%)', v_req.status;
  end if;
  update stock_requests
     set status = 'approved', decided_by = v_caller, decided_at = now(), updated_at = now()
   where id = p_request;
  return jsonb_build_object('id', p_request, 'status', 'approved');
end $$;

-- deny: requested -> denied (signed-in, gated). Reason mandatory.
create or replace function public.deny_request(p_request uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_req stock_requests; v_caller uuid; v_reason text := nullif(btrim(coalesce(p_reason,'')), '');
begin
  if v_reason is null then raise exception 'invalid: a denial needs a reason'; end if;
  select * into v_req from stock_requests where id = p_request for update;
  if not found then raise exception 'not found: request'; end if;
  v_caller := assert_can_decide_request(v_req);
  if v_req.status <> 'requested' then
    raise exception 'invalid: request is not open (%)', v_req.status;
  end if;
  update stock_requests
     set status = 'denied', decided_by = v_caller, decided_at = now(),
         denial_reason = v_reason, updated_at = now()
   where id = p_request;
  return jsonb_build_object('id', p_request, 'status', 'denied');
end $$;

-- mark sent: approved -> in_transit (signed-in, gated). No stock moves yet.
create or replace function public.mark_request_sent(p_request uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_req stock_requests; v_caller uuid;
begin
  select * into v_req from stock_requests where id = p_request for update;
  if not found then raise exception 'not found: request'; end if;
  v_caller := assert_can_decide_request(v_req);
  if v_req.status <> 'approved' then
    raise exception 'invalid: request is not approved (%)', v_req.status;
  end if;
  update stock_requests
     set status = 'in_transit', sent_by = v_caller, sent_at = now(), updated_at = now()
   where id = p_request;
  return jsonb_build_object('id', p_request, 'status', 'in_transit');
end $$;

-- cancel: requested -> cancelled (the asker, through the guest grant seam).
create or replace function public.cancel_request(p_org uuid, p_room_id uuid, p_request uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_req stock_requests;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  select * into v_req from stock_requests where id = p_request for update;
  if not found then raise exception 'not found: request'; end if;
  -- Bind the guest to their own room + org (taken from the grant, never the client).
  if v_req.organization_id <> p_org or v_req.room_id <> p_room_id then
    raise exception 'forbidden: request is not for this room';
  end if;
  if v_req.status <> 'requested' then
    raise exception 'invalid: only an open request can be cancelled (%)', v_req.status;
  end if;
  update stock_requests set status = 'cancelled', updated_at = now() where id = p_request;
  return jsonb_build_object('id', p_request, 'status', 'cancelled');
end $$;

-- receive: in_transit -> received (the asker rescans, or a signed-in user confirms).
-- Counts settle HERE, through the existing service-role move primitive. Partial and
-- zero receipts are legal; the real amount moves, and the shortfall stays visible.
create or replace function public.receive_request(
  p_org               uuid,
  p_room_id           uuid,
  p_request           uuid,
  p_received_quantity integer,
  p_submitter         text,
  p_received_by       uuid default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_req      stock_requests;
  v_name     text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_src_item uuid;
  v_src_room uuid;
  v_move     jsonb;
  v_transfer uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'forbidden: service role only';
  end if;
  if p_received_quantity is null or p_received_quantity < 0 then
    raise exception 'invalid: received quantity must be zero or more';
  end if;

  select * into v_req from stock_requests where id = p_request for update;
  if not found then raise exception 'not found: request'; end if;
  if v_req.organization_id <> p_org or v_req.room_id <> p_room_id then
    raise exception 'forbidden: request is not for this room';
  end if;
  if v_req.status <> 'in_transit' then
    raise exception 'invalid: request is not in transit (%)', v_req.status;
  end if;

  -- Receiving more than was sent is physically nonsensical and, unclamped, would let a
  -- hostile or fat-fingered quantity drain the hub past what this request is for. Partial
  -- (< quantity) is the only legitimate deviation. Clamp to the requested amount.
  if p_received_quantity > v_req.quantity then
    p_received_quantity := v_req.quantity;
  end if;

  if p_received_quantity > 0 then
    -- Source = the room holding the most of this product: within the fulfilling (hub)
    -- building when the request was routed, else anywhere in the org. Never the requesting
    -- room itself. If none holds it, fail loudly rather than transfer zero.
    select ii.id, ii.room_id into v_src_item, v_src_room
      from inventory_items ii
      join rooms r on r.id = ii.room_id
     where ii.organization_id = p_org
       and (v_req.fulfilling_location_id is null or r.location_id = v_req.fulfilling_location_id)
       and r.id <> v_req.room_id
       and ii.canonical_item_id = v_req.canonical_item_id
       and ii.removed_at is null
     order by ii.quantity_on_hand desc
     limit 1;
    if v_src_item is null then
      raise exception 'invalid: the hub has none of that on record to send';
    end if;
    -- Reuse the existing service-role room->room mover (transfer + ledger + soft-remove).
    -- It raises if the hub's recorded on-hand is short, which surfaces a real count drift.
    v_move := room_qr_move_item(p_org, v_src_room, v_req.room_id, v_src_item,
                                p_received_quantity, coalesce(v_name, 'request'));
    v_transfer := (v_move->>'transfer_id')::uuid;
  end if;

  update stock_requests
     set status = 'received', received_quantity = p_received_quantity, received_at = now(),
         received_by = p_received_by, received_by_name = v_name,
         transfer_id = v_transfer, updated_at = now()
   where id = p_request;
  return jsonb_build_object(
    'id', p_request, 'status', 'received',
    'received_quantity', p_received_quantity, 'transfer_id', v_transfer);
end $$;

-- Signed-in decision RPCs: authenticated may execute; the internal gate does the rest.
revoke all on function public.approve_request(uuid) from public, anon;
revoke all on function public.deny_request(uuid, text) from public, anon;
revoke all on function public.mark_request_sent(uuid) from public, anon;
grant execute on function public.approve_request(uuid) to authenticated;
grant execute on function public.deny_request(uuid, text) to authenticated;
grant execute on function public.mark_request_sent(uuid) to authenticated;

-- Guest-grant RPCs: service role only.
revoke all on function public.assert_can_decide_request(stock_requests) from public, anon, authenticated;
revoke all on function public.cancel_request(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.receive_request(uuid, uuid, uuid, integer, text, uuid)
  from public, anon, authenticated;

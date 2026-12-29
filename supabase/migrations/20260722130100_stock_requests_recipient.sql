-- 20260722130100_stock_requests_recipient.sql
-- PM-363: let the asker choose who an ask goes to — a named person or a building.
--
-- Today every ask routes to the org's hub (fulfilling_location_id) and nothing
-- records who it was FOR. That works with one hub and one obvious answerer; it
-- fails the moment there is more than one ("who gets the notification?" — the
-- same weakness as the WhatsApp thread we are replacing). This records the intended
-- recipient so the approver inbox can show an ask to the person or building it names.
--
-- Two kinds of recipient, both real:
--   * a named person  -> recipient_user_id set.
--   * a whole building -> recipient_location_id set, recipient_user_id null.
--
-- recipient_location_id is ALSO set when addressing a person — to that person's home
-- building (or the hub as a last resort). That denormalised building is the
-- building-wide FALLBACK: an ask named to someone who is out today stays visible to
-- whoever covers their building. The writer resolves it best-effort (home, else the
-- caller's chosen building, else the hub). When NONE of those exist — a hub-less org
-- addressing a person with no home building — the ask is still addressed to the person
-- alone (recipient_location_id null); it can't dead-end, it just has no building to
-- fall back to. So there is deliberately NO "must carry a building" check constraint:
-- forcing one would reject that ask with a raw error, a dead end the feature exists to
-- avoid. The person is still notified, and the inbox shows it to them directly.
--
-- Unaddressed asks (both null) keep today's behaviour exactly — visible org-wide,
-- routed to the hub via fulfilling_location_id. Nobody is forced to choose.
--
-- fulfilling_location_id is unchanged and still decides WHO can approve
-- (assert_can_decide_request); recipient addressing is about visibility + who is
-- notified, not about re-deciding the buy/move rule.

-- ---------------------------------------------------------------------------
-- 1. Columns. Both nullable and independent — a person-address carries a fallback
--    building when one can be resolved, but is legal without one (see header).
-- ---------------------------------------------------------------------------
alter table public.stock_requests
  add column if not exists recipient_user_id     uuid references public.users (id) on delete set null,
  add column if not exists recipient_location_id uuid references public.locations (id) on delete set null;

comment on column public.stock_requests.recipient_user_id is
  'PM-363: the person this ask is addressed to (NULL = addressed to a building or '
  'unaddressed). Validated to be a member of the same org at write time.';
comment on column public.stock_requests.recipient_location_id is
  'PM-363: the building this ask is addressed to, OR the addressed person''s home '
  'building (the building-wide fallback so a person who is out stays covered). NULL '
  'when the ask is unaddressed, or when a person-addressed ask has no resolvable '
  'building (a hub-less org with a home-less recipient).';

-- Historical note: an earlier revision added a `stock_requests_recipient_fallback_check`
-- forcing a person-address to carry a building. That rejected the hub-less/home-less
-- case with a raw constraint error (a dead end), so it is intentionally NOT created and
-- is dropped if a prior apply added it.
alter table public.stock_requests drop constraint if exists stock_requests_recipient_fallback_check;

-- The inbox filters "addressed to me OR to my building": index both lookups.
create index if not exists stock_requests_recipient_user_idx
  on public.stock_requests (recipient_user_id) where recipient_user_id is not null;
create index if not exists stock_requests_recipient_location_idx
  on public.stock_requests (recipient_location_id) where recipient_location_id is not null;

-- ---------------------------------------------------------------------------
-- 2. Writer gains two recipient params. The guest picks an id, but p_org comes from
--    the signed grant (never the client), and the RPC REJECTS any recipient outside
--    p_org — so a guest can never address an ask to anyone outside the room's org.
--
--    Signature changes (6 -> 8 args), so create the new function then drop the old
--    one to avoid an overload-ambiguity error on a 6-arg call. Callers are updated
--    to pass the recipient explicitly; both new params default null so an unaddressed
--    ask is still a legal call.
-- ---------------------------------------------------------------------------
create or replace function public.room_qr_request_stock(
  p_org                 uuid,
  p_room_id             uuid,
  p_canonical_item_id   uuid,
  p_display_name        text,
  p_qty                 integer,
  p_submitter           text,
  p_recipient_user      uuid default null,
  p_recipient_location  uuid default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id                    uuid;
  v_name                  text := nullif(btrim(coalesce(p_submitter, '')), '');
  v_display               text := nullif(btrim(coalesce(p_display_name, '')), '');
  v_display_from_catalog  text;
  v_room_loc              uuid;
  v_hub                   uuid;
  v_rcpt_user             uuid := null;
  v_rcpt_loc              uuid := null;
  v_rcpt_home             uuid;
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
    -- when the caller sends none. Carried forward unchanged from the freeform writer
    -- (20260721130553_stock_requests_freeform.sql).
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

  -- Recipient (PM-363). A person wins over a building if both are somehow sent.
  -- Every id is re-checked against p_org so a guest cannot address outside the org.
  if p_recipient_user is not null then
    select home_location_id into v_rcpt_home
      from users
     where id = p_recipient_user and organization_id = p_org and removed_at is null;
    if not found then
      raise exception 'invalid: recipient is not a member of this organisation';
    end if;
    v_rcpt_user := p_recipient_user;
    -- Carry a fallback building when one exists: their home, else the caller's chosen
    -- building (if valid, checked below), else the hub. It keeps the ask visible to a
    -- building even if the named person is out. If none resolves (a hub-less org, a
    -- home-less recipient) the ask stays addressed to the person alone — never rejected.
    v_rcpt_loc := v_rcpt_home;
  elsif p_recipient_location is not null then
    -- Building address: must be a building in this org.
    perform 1 from locations where id = p_recipient_location and organization_id = p_org;
    if not found then
      raise exception 'invalid: recipient building is not in this organisation';
    end if;
    v_rcpt_loc := p_recipient_location;
  end if;

  -- Backfill the person-address fallback when their home was unset.
  if v_rcpt_user is not null and v_rcpt_loc is null then
    if p_recipient_location is not null then
      perform 1 from locations where id = p_recipient_location and organization_id = p_org;
      if found then v_rcpt_loc := p_recipient_location; end if;
    end if;
    v_rcpt_loc := coalesce(v_rcpt_loc, v_hub);
  end if;

  insert into stock_requests
    (organization_id, room_id, canonical_item_id, display_name, quantity,
     requested_by_name, fulfilling_location_id, status,
     recipient_user_id, recipient_location_id)
    values (p_org, p_room_id, p_canonical_item_id, v_display,
            p_qty, v_name, v_hub, 'requested',
            v_rcpt_user, v_rcpt_loc)
    returning id into v_id;
  return v_id;
end $$;

-- Drop the superseded 6-arg overload so a 6-arg call is unambiguous, and lock the
-- new signature to the service role (guest-grant seam), matching the original.
drop function if exists public.room_qr_request_stock(uuid, uuid, uuid, text, integer, text);
revoke all on function public.room_qr_request_stock(uuid, uuid, uuid, text, integer, text, uuid, uuid)
  from public, anon, authenticated;

-- Atomic, replay-safe commit of a human-confirmed scan count.
--
-- ACTIVATED. This landed as a contract with `atomic_scan_commit` false and no
-- caller. It is now reachable: `POST /api/mobile/scan/commit` calls it, the
-- capability is true, and the native Scan tab writes counts through it. The
-- deployment order that implies is absolute — this migration must be applied
-- before the release that turns the capability on, or the Save button 500s.
--
-- The native Scan tab reads a shelf, a person confirms every line, and the whole
-- confirmation is applied as one transaction or not at all. Counts are written
-- through the existing apply_inventory_change_v2 seam rather than a second
-- writer, so the audit trail, capability gate and impossible-count rejection are
-- the same ones every other surface goes through.

-- ---------------------------------------------------------------------------
-- Replay ledger. A handheld retries; the durable capture queue replays under a
-- stable idempotency key. The unique key below is what makes a retried commit
-- return the original receipt instead of applying a second time.
-- ---------------------------------------------------------------------------
create table if not exists public.scan_commits (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  room_id         uuid not null references public.rooms (id) on delete cascade,
  request_id      text not null,
  committed_by    uuid not null references auth.users (id),
  line_count      integer not null check (line_count >= 0),
  receipt         jsonb not null,
  created_at      timestamptz not null default now()
);

create unique index if not exists scan_commits_org_request_key
  on public.scan_commits (organization_id, request_id);
create index if not exists scan_commits_org_created_idx
  on public.scan_commits (organization_id, created_at desc);

alter table public.scan_commits enable row level security;

-- Readable within the tenant; never writable directly. Only the SECURITY DEFINER
-- RPC below inserts, so a commit cannot be forged or back-dated by a tenant token.
drop policy if exists scan_commits_select_own_org on public.scan_commits;
create policy scan_commits_select_own_org on public.scan_commits
  for select using (organization_id = public.current_organization_id());

revoke all on table public.scan_commits from anon, authenticated;
grant select on table public.scan_commits to authenticated;

-- ---------------------------------------------------------------------------
-- The commit itself.
--
-- p_lines is [{ "inventory_item_id": uuid, "counted_quantity": int }, ...].
-- Every line must name a live inventory row that belongs to the caller's
-- organization AND sits in p_room, or the whole call aborts. A line whose count
-- already matches is accepted and recorded, but writes no change.
-- ---------------------------------------------------------------------------
create or replace function public.commit_scan_count(
  p_room uuid,
  p_request_id text,
  p_lines jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org      uuid := public.current_organization_id();
  v_actor    uuid := auth.uid();
  v_existing public.scan_commits%rowtype;
  v_line     jsonb;
  v_item     uuid;
  v_raw      numeric;
  v_counted  integer;
  v_current  integer;
  v_change   uuid;
  v_applied  jsonb := '[]'::jsonb;
  v_count    integer := 0;
  v_receipt  jsonb;
begin
  if public.role_has_capability(v_actor, 'inventory.adjust') is not true then
    raise exception 'forbidden: capability';
  end if;
  if v_org is null then
    raise exception 'forbidden: organization';
  end if;
  if p_request_id is null or btrim(p_request_id) = '' then
    raise exception 'invalid: request identity is required';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'invalid: lines must be an array';
  end if;

  -- Replay: return the original receipt untouched. Checked before any write so a
  -- retry can never apply a second time.
  select * into v_existing
    from public.scan_commits
   where organization_id = v_org and request_id = p_request_id;
  if found then
    return v_existing.receipt || jsonb_build_object('replayed', true);
  end if;

  -- The room must be this tenant's. Which rooms may be captured into is a
  -- product rule the client and the read layer own (reserved rooms are excluded
  -- there); what this contract guarantees is that the room is in-tenant.
  if not exists (
    select 1 from public.rooms
     where id = p_room and organization_id = v_org
  ) then
    raise exception 'not found: room';
  end if;

  for v_line in select * from jsonb_array_elements(p_lines)
  loop
    if jsonb_typeof(v_line) <> 'object' then
      raise exception 'invalid: line must be an object';
    end if;

    begin
      v_item := (v_line ->> 'inventory_item_id')::uuid;
    exception when others then
      raise exception 'invalid: inventory_item_id';
    end;

    if jsonb_typeof(v_line -> 'counted_quantity') <> 'number' then
      raise exception 'invalid: counted_quantity must be a number';
    end if;
    -- Read as numeric first: assigning straight to an integer would silently
    -- round 2.5 into a real count rather than refusing it.
    v_raw := (v_line ->> 'counted_quantity')::numeric;
    if v_raw <> trunc(v_raw) then
      raise exception 'invalid: counted_quantity must be a whole number';
    end if;
    if v_raw < 0 then
      raise exception 'invalid: counted_quantity must not be negative';
    end if;
    v_counted := v_raw::integer;

    -- Tenant AND room scoping in one predicate: an item from a sibling room, a
    -- removed row, or another organization is simply not found.
    select quantity_on_hand into v_current
      from public.inventory_items
     where id = v_item
       and organization_id = v_org
       and room_id = p_room
       and removed_at is null
     for update;
    if not found then
      raise exception 'not found: inventory item';
    end if;

    if v_counted <> v_current then
      -- 'manual', not 'camera'. apply_inventory_change_v2 refuses a camera source
      -- outright because camera-attributed writes must go through the review
      -- decision path. This is a person asserting a number they confirmed on
      -- screen; the photo only informed it. The scan provenance is not lost —
      -- it is carried in the resolution proof below.
      v_change := public.apply_inventory_change_v2(
        v_item,
        v_counted - v_current,
        'manual'::public.inventory_change_source_t,
        jsonb_build_object(
          -- 'user_confirmed' is the proof vocabulary apply_inventory_change_v2
          -- accepts, and it is the accurate one: a person read the number on
          -- screen and confirmed it. `via` keeps the scan provenance without
          -- inventing a proof kind the contract does not know.
          'kind', 'user_confirmed',
          'via', 'scan_commit',
          'room_id', p_room,
          'request_id', p_request_id,
          'counted_quantity', v_counted,
          'previous_quantity', v_current
        )
      );
      v_applied := v_applied || jsonb_build_object(
        'inventory_item_id', v_item,
        'change_id', v_change,
        'previous_quantity', v_current,
        'counted_quantity', v_counted
      );
    end if;

    v_count := v_count + 1;
  end loop;

  v_receipt := jsonb_build_object(
    'room_id', p_room,
    'request_id', p_request_id,
    'line_count', v_count,
    'applied', v_applied,
    'replayed', false
  );

  insert into public.scan_commits (
    organization_id, room_id, request_id, committed_by, line_count, receipt
  ) values (
    v_org, p_room, p_request_id, v_actor, v_count, v_receipt
  ) returning id into v_change;

  return v_receipt || jsonb_build_object('commit_id', v_change);
end;
$$;

revoke execute on function public.commit_scan_count(uuid, text, jsonb) from public, anon;
grant execute on function public.commit_scan_count(uuid, text, jsonb) to authenticated;

comment on function public.commit_scan_count(uuid, text, jsonb) is
  'Applies a human-confirmed scan count atomically and idempotently. Reached by POST /api/mobile/scan/commit behind the atomic_scan_commit capability.';

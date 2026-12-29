-- The review queue starts teaching the matcher instead of only draining it.
--
-- match_inventory_item can only award the 0.95 score an automatic write needs
-- from an EXACT name hit: the item's display_name, or the global catalog's
-- canonical_name/alt_names. Everything softer is trigram similarity, which by
-- construction cannot reach 0.95. Vision workflows return vendor wording
-- ("Poland Spring Water 16.9oz"), so in practice almost nothing matched
-- strongly, and — this is the part that mattered — a reviewer resolving that
-- detection by hand taught the system nothing. The same product came back
-- unmatched on the next event, forever. Fixing the evidence flags alone would
-- not have produced a single automatic write while this was true.
--
-- Why a new table rather than appending to canonical_items.alt_names:
-- canonical_items is GLOBAL, shared by every tenant. Writing one customer's
-- vocabulary there would change matching for all of them — a cross-tenant leak
-- through a column nobody thinks of as tenant data. This table is org-scoped
-- and resolves to the same canonical_item_id, so it feeds the existing 0.95
-- branch instead of adding a second way to match.

create table if not exists public.org_item_aliases (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  -- Keyed on the canonical product, not one room's stock row, so a lesson
  -- learned reviewing the pantry also applies in the stockroom. This is the
  -- same key the global catalog tier resolves to.
  canonical_item_id uuid not null
    references public.canonical_items(id) on delete cascade,
  alias text not null
    constraint org_item_aliases_alias_not_blank check (btrim(alias) <> ''),
  source text not null default 'camera_review'
    constraint org_item_aliases_source_domain
      check (source in ('camera_review', 'manual')),
  created_by uuid null references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);

comment on table public.org_item_aliases is
  'Organization-scoped product-name aliases learned from human review. Feeds '
  'match_inventory_item''s canonical tier. Never global: canonical_items.alt_names '
  'is shared across tenants and must not carry one customer''s vocabulary.';

-- One wording resolves to exactly one product per organization. Case-folded,
-- because the matcher folds case before comparing and two rows differing only
-- in case would make which product wins depend on physical row order.
create unique index if not exists org_item_aliases_org_alias_key
  on public.org_item_aliases (organization_id, lower(alias));
create index if not exists org_item_aliases_canonical_idx
  on public.org_item_aliases (canonical_item_id);

alter table public.org_item_aliases enable row level security;

-- Readable by the org (the settings/review surfaces show what has been learned),
-- writable only through approve_inference_result_items. A direct insert grant
-- would let any member repoint a wording at another product, which silently
-- redirects future automatic writes.
-- `drop ... if exists` first: `create policy` has no IF NOT EXISTS, so without
-- this the file is not re-runnable, and anything that replays it against a
-- database that already has the policy dies here. Matches how every other
-- policy in this repo is written (see 20260731171849).
drop policy if exists org_item_aliases_select on public.org_item_aliases;
create policy org_item_aliases_select on public.org_item_aliases
  for select to authenticated
  using (organization_id = public.current_organization_id());

-- `authenticated` is named explicitly: this project default-grants ALL on new
-- public tables, so revoking only public/anon leaves members with INSERT,
-- UPDATE and DELETE. RLS (no write policy) would still refuse them, but a
-- table's grants should not depend on a policy to be correct.
revoke all on table public.org_item_aliases from public, anon, authenticated;
grant select on table public.org_item_aliases to authenticated;
grant select, insert, update, delete on table public.org_item_aliases to service_role;

-- 1. The matcher consults the organization's own vocabulary first.
create or replace function public.match_inventory_item(
  p_org uuid,
  p_room uuid,
  p_name text,
  out item_id uuid,
  out score numeric,
  out ambiguous boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_norm text := btrim(lower(coalesce(p_name, '')));
  v_exact_count integer;
  v_canon uuid;
  v_canon_count integer;
  v_top numeric;
  v_second numeric;
begin
  item_id := null;
  score := 0;
  ambiguous := false;

  if auth.role() <> 'service_role'
     and p_org is distinct from public.current_organization_id() then
    raise exception 'forbidden: org mismatch';
  end if;
  if not exists (
    select 1
      from public.rooms r
     where r.id = p_room
       and r.organization_id = p_org
       and lower(r.name) not in ('unassigned', 'receiving')
  ) then
    raise exception 'forbidden: invalid source room';
  end if;
  if v_norm = '' then
    return;
  end if;

  select count(*)
    into v_exact_count
    from public.inventory_items ii
   where ii.organization_id = p_org
     and ii.room_id = p_room
     and ii.removed_at is null
     and lower(ii.display_name) = v_norm;
  if v_exact_count = 1 then
    select ii.id
      into item_id
      from public.inventory_items ii
     where ii.organization_id = p_org
       and ii.room_id = p_room
       and ii.removed_at is null
       and lower(ii.display_name) = v_norm;
    score := 1.0;
    return;
  elsif v_exact_count > 1 then
    score := 1.0;
    ambiguous := true;
    return;
  end if;

  -- What this organization has already taught us, first.
  --
  -- canonical_items is GLOBAL: its alt_names are shared by every tenant, so a
  -- reviewer's correction can never be written there without leaking one
  -- customer's vocabulary into another's matching. org_item_aliases is the
  -- org-scoped equivalent, and it resolves to the same canonical_item_id the
  -- global tier produces — so it feeds the identical downstream branch below
  -- rather than adding a second way to match, and earns the same 0.95.
  select a.canonical_item_id
    into v_canon
    from public.org_item_aliases a
   where a.organization_id = p_org
     and lower(a.alias) = v_norm
   limit 1;

  if v_canon is null then
    select c.id
      into v_canon
      from public.canonical_items c
     where lower(c.canonical_name) = v_norm
        or v_norm = any (
          select lower(alias_name)
            from unnest(c.alt_names) alias_name
        )
     order by c.id
     limit 1;
  end if;
  if v_canon is not null then
    select count(*)
      into v_canon_count
      from public.inventory_items ii
     where ii.organization_id = p_org
       and ii.room_id = p_room
       and ii.removed_at is null
       and ii.canonical_item_id = v_canon;
    if v_canon_count = 1 then
      select ii.id
        into item_id
        from public.inventory_items ii
       where ii.organization_id = p_org
         and ii.room_id = p_room
         and ii.removed_at is null
         and ii.canonical_item_id = v_canon;
      score := 0.95;
      return;
    elsif v_canon_count > 1 then
      score := 0.95;
      ambiguous := true;
      return;
    end if;
  end if;

  select candidate.id, candidate.similarity_score
    into item_id, v_top
    from (
      select
        ii.id,
        extensions.similarity(lower(ii.display_name), v_norm) as similarity_score,
        ii.quantity_on_hand
      from public.inventory_items ii
      where ii.organization_id = p_org
        and ii.room_id = p_room
        and ii.removed_at is null
        and (
          lower(ii.display_name) like '%' || v_norm || '%'
          or extensions.similarity(lower(ii.display_name), v_norm) >= 0.25
        )
      order by similarity_score desc, ii.quantity_on_hand desc, ii.id
      limit 1
    ) candidate;
  if item_id is null then
    return;
  end if;
  score := v_top;

  select max(candidate.similarity_score)
    into v_second
    from (
      select extensions.similarity(
        lower(ii.display_name),
        v_norm
      ) as similarity_score
      from public.inventory_items ii
      where ii.organization_id = p_org
        and ii.room_id = p_room
        and ii.removed_at is null
        and ii.id <> item_id
        and (
          lower(ii.display_name) like '%' || v_norm || '%'
          or extensions.similarity(lower(ii.display_name), v_norm) >= 0.25
        )
    ) candidate;
  if v_second is not null and (v_top - v_second) < 0.05 then
    ambiguous := true;
  end if;
end;
$$;

revoke execute on function public.match_inventory_item(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.match_inventory_item(uuid, uuid, text)
  to service_role;

-- 2. Review records what it taught.
create or replace function public.approve_inference_result_items(
  p_result uuid,
  p_items jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_camera uuid;
  v_room uuid;
  v_status_existing text;
  v_pending jsonb;
  v_d jsonb;
  v_original jsonb;
  v_item uuid;
  v_original_item uuid;
  v_qty integer;
  v_original_qty integer;
  v_source_index integer;
  v_change uuid;
  v_class text;
  v_canonical uuid;
begin
  if public.role_has_capability(auth.uid(), 'vision.accept') is not true then
    raise exception 'forbidden: capability';
  end if;
  select ir.camera_id, ir.source_room_id, ir.status, ir.pending_deltas
    into v_camera, v_room, v_status_existing, v_pending
    from public.inference_results ir
   where ir.id = p_result and ir.organization_id = v_org for update;
  if not found then raise exception 'forbidden: result not in org'; end if;
  if v_status_existing is distinct from 'needs_review' then
    raise exception 'conflict: result not awaiting review';
  end if;

  perform 1 from public.cameras c
   where c.id = v_camera and c.organization_id = v_org for update;
  if not found then raise exception 'conflict: result source camera unavailable'; end if;
  select r.id into v_room from public.rooms r
   where r.organization_id = v_org and r.id = v_room
     and lower(r.name) not in ('unassigned', 'receiving') for update;
  if not found then raise exception 'conflict: result source room unavailable'; end if;

  if jsonb_typeof(coalesce(v_pending, '[]'::jsonb)) <> 'array'
     or p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid: approval items must be an array';
  end if;
  if jsonb_array_length(p_items) = 0
     or jsonb_array_length(p_items) <> jsonb_array_length(v_pending) then
    raise exception 'invalid: approval must include exactly one edit per detected item';
  end if;

  for v_d in
    select value from jsonb_array_elements(p_items)
     order by value->>'source_index'
  loop
    begin
      v_source_index := nullif(v_d->>'source_index', '')::integer;
      v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
      v_qty := nullif(v_d->>'quantity', '')::integer;
    exception when others then
      raise exception
        'invalid: approval item requires a valid source index, inventory item, and quantity';
    end;
    if v_source_index is null or v_source_index < 0 or v_source_index > 499
       or v_item is null or v_qty is null or v_qty = 0
       or abs(v_qty::bigint) > 1000000 then
      raise exception 'invalid: approval item requires a non-zero quantity';
    end if;
    if (
      select count(*) from jsonb_array_elements(p_items) submitted(value)
       where nullif(value->>'source_index', '')::integer = v_source_index
    ) <> 1 then
      raise exception 'invalid: each detected item must be edited exactly once';
    end if;
    if (
      select count(*) from jsonb_array_elements(v_pending) pending(value)
       where nullif(value->>'source_index', '')::integer = v_source_index
    ) <> 1 then
      raise exception 'invalid: submitted edit does not match one pending detection';
    end if;
    select value into v_original from jsonb_array_elements(v_pending) pending(value)
     where nullif(value->>'source_index', '')::integer = v_source_index;
    begin
      if nullif(v_original->>'source_index', '')::integer is distinct from v_source_index then
        raise exception 'invalid: pending detection index mismatch';
      end if;
      v_original_item := nullif(v_original->>'inventory_item_id', '')::uuid;
      v_original_qty := nullif(v_original->>'quantity', '')::integer;
    exception when others then
      raise exception 'invalid: pending detection is malformed';
    end;
    if v_original_qty is null or v_original_qty = 0
       or sign(v_original_qty) is distinct from sign(v_qty) then
      raise exception 'invalid: approval cannot reverse the detected direction';
    end if;
    if v_original_item is not null and v_item is distinct from v_original_item then
      raise exception 'invalid: a resolved detection cannot be changed to another item';
    end if;
    perform 1 from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org
       and ii.room_id = v_room and ii.removed_at is null for update;
    if not found then raise exception 'forbidden: inventory item not in source room'; end if;
  end loop;

  if exists (
    select 1 from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
    having min(sign((entry.value->>'quantity')::integer))
       <> max(sign((entry.value->>'quantity')::integer))
  ) then
    raise exception 'conflict: opposing changes for one inventory item';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) entry(value)
      join public.inventory_items ii
        on ii.id = (entry.value->>'inventory_item_id')::uuid
     group by ii.id, ii.quantity_on_hand
    having ii.quantity_on_hand::bigint
      + sum((entry.value->>'quantity')::integer)::bigint < 0
  ) then
    raise exception 'conflict: removal exceeds quantity on hand';
  end if;

  for v_item, v_qty in
    select (entry.value->>'inventory_item_id')::uuid,
           sum((entry.value->>'quantity')::integer)::integer
      from jsonb_array_elements(p_items) entry(value)
     group by (entry.value->>'inventory_item_id')::uuid
     order by (entry.value->>'inventory_item_id')::uuid
  loop
    v_change := public.apply_inventory_change(
      v_org, v_item, v_qty, 'camera', null::uuid,
      jsonb_build_object(
        'kind', 'vision_verified', 'camera_id', v_camera, 'room_id', v_room,
        'inference_result_id', p_result
      )::text,
      auth.uid()
    );
    update public.inventory_changes set inference_result_id = p_result where id = v_change;
  end loop;

  -- Learn the vendor/VLM's wording for the item the reviewer chose.
  --
  -- Only when the gate could NOT resolve the detection itself: a delta that
  -- arrived with an inventory_item_id was already matched, so there is nothing
  -- to teach. This is the loop that stops a reviewer re-answering "Poland Spring
  -- Water 16.9oz is our Bottled Water" every single time the camera sees it.
  for v_d in
    select value from jsonb_array_elements(p_items) order by value->>'source_index'
  loop
    v_source_index := nullif(v_d->>'source_index', '')::integer;
    v_item := nullif(v_d->>'inventory_item_id', '')::uuid;
    select value into v_original from jsonb_array_elements(v_pending) pending(value)
     where nullif(value->>'source_index', '')::integer = v_source_index;
    if nullif(v_original->>'inventory_item_id', '') is not null then
      continue;  -- already resolved; the reviewer confirmed rather than taught
    end if;
    v_class := nullif(btrim(v_original->>'class_name'), '');
    if v_class is null then
      continue;
    end if;
    -- Aliases resolve through canonical_item_id so one lesson carries to every
    -- room that stocks the product, exactly like the catalog tier it joins. An
    -- item with no canonical id cannot be taught this way; skip rather than
    -- inventing a second, room-local matching path.
    select ii.canonical_item_id into v_canonical
      from public.inventory_items ii
     where ii.id = v_item and ii.organization_id = v_org;
    if v_canonical is null then
      continue;
    end if;
    -- First teaching wins. If this wording already points somewhere else in this
    -- organization, a silent repoint would move future stock to another product
    -- on the strength of one review, so leave it and let the reviewer keep
    -- deciding case by case.
    insert into public.org_item_aliases
      (organization_id, canonical_item_id, alias, source, created_by)
    values (v_org, v_canonical, v_class, 'camera_review', auth.uid())
    on conflict do nothing;
  end loop;

  update public.inference_results
     set status = 'approved', pending_deltas = null,
         reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_result;
end;
$$;

revoke execute on function public.approve_inference_result_items(uuid, jsonb)
  from public, anon;
grant execute on function public.approve_inference_result_items(uuid, jsonb)
  to authenticated;

notify pgrst, 'reload schema';

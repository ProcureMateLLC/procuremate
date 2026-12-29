-- =============================================================================
-- Fuzzy inventory search + location awareness for Mate
-- (Platform Awareness Spec, 2026-06-04).
--
-- Adds pg_trgm trigram search so item lookup tolerates spelling, spacing, and
-- singular/plural, and surfaces each item's location/zone. Two RPCs:
--   search_inventory_fuzzy  — forward: rank items by trigram similarity, with room.
--   items_in_location       — reverse: items in a fuzzy-matched room (or the list
--                             of available rooms on a miss).
-- Both SECURITY INVOKER so RLS on inventory_items/locations/zones is the fence;
-- they also filter organization_id = p_org to mirror the existing chat reads.
-- Reads only — no write path changes.
-- =============================================================================

create extension if not exists pg_trgm;

-- Trigram GIN indexes keep the LIKE substring scan fast on growing catalogs.
-- pg_trgm is CASE-SENSITIVE, and item names are stored title-cased ("Bed Frames")
-- while queries arrive lowercased — so we index and compare on lower(...) to make
-- matching case-insensitive (expression index matches the lower() in the WHERE).
create index if not exists inventory_items_display_name_trgm
  on inventory_items using gin (lower(display_name) gin_trgm_ops);
create index if not exists locations_name_trgm
  on locations using gin (lower(name) gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- Forward search: "how much / where is <item>". The LIKE substring catches exact
-- and contained matches; an explicit similarity(...) >= 0.25 trigram threshold
-- catches typos/spacing/plural. We compare with similarity() directly rather than
-- the % operator + pg_trgm.similarity_threshold GUC, because setting that GUC
-- requires a privilege the app role may lack — an explicit threshold is also
-- self-documenting. Everything runs on lower(...) for case-insensitive matching;
-- the lower() GIN index still accelerates the LIKE path.
-- ---------------------------------------------------------------------------
create or replace function search_inventory_fuzzy(
  p_org   uuid,
  p_query text,
  p_limit int default 20
) returns table (
  id uuid,
  display_name text,
  category text,
  quantity_on_hand integer,
  reorder_point integer,
  unit text,
  location text,
  zone text,
  score real
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  -- Defense in depth: the app layer already rejects blank queries (Zod min(1) +
  -- the wrapper throw), but raise loudly here too so a NULL/blank can never
  -- silently degrade to an empty "nothing found".
  if p_query is null or btrim(p_query) = '' then
    raise exception 'invalid: query must not be null or blank';
  end if;
  -- ORDER BY repeats the similarity expression (not the `score` output alias) to
  -- avoid plpgsql RETURNS TABLE shadowing the alias with the OUT variable.
  return query
    select i.id, i.display_name, i.category, i.quantity_on_hand,
           i.reorder_point, i.unit,
           l.name  as location,
           z.label as zone,
           similarity(lower(i.display_name), lower(p_query)) as score
      from inventory_items i
      left join locations l on l.id = i.location_id
      left join zones     z on z.id = i.zone_id
     where i.organization_id = p_org
       and i.removed_at is null
       and (lower(i.display_name) like '%' || lower(p_query) || '%'
            or similarity(lower(i.display_name), lower(p_query)) >= 0.25)
     order by similarity(lower(i.display_name), lower(p_query)) desc,
              i.quantity_on_hand desc
     limit greatest(coalesce(p_limit, 20), 1);
end $$;

revoke all on function search_inventory_fuzzy(uuid, text, int) from public, anon;
grant execute on function search_inventory_fuzzy(uuid, text, int) to authenticated;

-- ---------------------------------------------------------------------------
-- Reverse lookup: "what's in the <room>". Fuzzy-match the room name, return its
-- items; on no room match return the org's available room names so the caller
-- can self-correct instead of denying.
-- ---------------------------------------------------------------------------
create or replace function items_in_location(
  p_org      uuid,
  p_location text,
  p_limit    int default 50
) returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_loc_id    uuid;
  v_loc_name  text;
  v_items     jsonb;
  v_available jsonb;
begin
  -- Defense in depth: app layer already rejects blank input; raise loudly here too.
  if p_location is null or btrim(p_location) = '' then
    raise exception 'invalid: location must not be null or blank';
  end if;

  -- Explicit similarity threshold (>= 0.2) rather than the % operator + GUC; see
  -- the search_inventory_fuzzy header for why.
  select l.id, l.name into v_loc_id, v_loc_name
    from locations l
   where l.organization_id = p_org
     and (lower(l.name) like '%' || lower(p_location) || '%'
          or similarity(lower(l.name), lower(p_location)) >= 0.2)
   order by similarity(lower(l.name), lower(p_location)) desc
   limit 1;

  if v_loc_id is null then
    select coalesce(jsonb_agg(l.name order by l.name), '[]'::jsonb)
      into v_available
      from locations l
     where l.organization_id = p_org;
    return jsonb_build_object(
      'matched', false,
      'locationName', null,
      'items', '[]'::jsonb,
      'available', v_available
    );
  end if;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id', x.id,
               'display_name', x.display_name,
               'quantity_on_hand', x.quantity_on_hand,
               'unit', x.unit,
               'category', x.category
             )
             order by x.display_name
           ),
           '[]'::jsonb
         )
    into v_items
    from (
      select i.id, i.display_name, i.quantity_on_hand, i.unit, i.category
        from inventory_items i
       where i.organization_id = p_org
         and i.location_id = v_loc_id
         and i.removed_at is null
       order by i.display_name
       limit greatest(coalesce(p_limit, 50), 1)
    ) x;

  return jsonb_build_object(
    'matched', true,
    'locationName', v_loc_name,
    'items', v_items,
    'available', '[]'::jsonb
  );
end $$;

revoke all on function items_in_location(uuid, text, int) from public, anon;
grant execute on function items_in_location(uuid, text, int) to authenticated;

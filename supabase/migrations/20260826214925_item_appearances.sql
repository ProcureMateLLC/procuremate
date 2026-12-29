-- What each product looks like, so the camera can pick from the room instead of
-- naming from the whole world (PM-442).
--
-- PM-441 measured the problem this exists to route around: Workflow B returns
-- ~7.9 items per shelf photo against ~1.9 that are actually catalogued, almost
-- never returns nothing, and names 13% of what it finds "unknown". It sees fine
-- and names badly -- repeated runs of one photo share ~5% of their product names,
-- while the BRAND is stable. So free-text naming cannot carry a catalog match,
-- and matching a picture against the ~30 things known to be in this room can.
--
-- One row per enrolled photo of a product. The average of an item's rows is what
-- the camera compares against; it is deliberately NOT stored, because a
-- materialized average is a cache that can silently disagree with its rows, and
-- at ~30 items x ~5 photos averaging on read costs nothing.
--
-- Deliberately NOT pgvector, though it is available in this project:
--   * the comparison runs on the customer's machine, so Postgres never computes
--     a distance and an ANN index would be dead weight over ~30 candidates;
--   * `vector` columns come back from PostgREST as strings and generate as
--     `string` in database.types.ts, where real[] generates as number[].
-- If cross-org appearance search ever becomes a thing, revisit -- enabling the
-- extension later is a one-line migration.

create table if not exists public.item_appearances (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  -- Keyed on the canonical product, not one room's stock row: a bottle looks the
  -- same in the pantry and the stockroom, so it is enrolled once. The org is in
  -- the key because canonical_items is GLOBAL -- two tenants stocking "bleach"
  -- have different bottles, and one customer's appearance must never decide
  -- another's matches.
  canonical_item_id uuid not null
    references public.canonical_items(id) on delete cascade,
  -- Unit-normalized, so the helper's comparison is a dot product. Enforced in the
  -- application layer (lib/vision/embedding-model.ts): a CHECK cannot express it
  -- without a subquery.
  embedding real[] not null
    constraint item_appearances_embedding_dim
      check (array_length(embedding, 1) between 64 and 2048),
  -- The artifact's identity, not a friendly name -- family/dataset/format/sha256.
  -- Both ends compare this string and refuse to match when it differs. A
  -- fingerprint taken by one model and compared against another still yields a
  -- confident answer, and that answer is wrong, so drift must be loud.
  embedding_model text not null
    constraint item_appearances_model_not_blank check (btrim(embedding_model) <> ''),
  source text not null
    constraint item_appearances_source_domain
      check (source in ('onboarding_scan', 'item_photo', 'review_confirm')),
  -- The archived org-uploads object this was computed from, so a model change can
  -- re-embed rather than asking the customer to re-photograph their shelves.
  -- Null once the source photo ages out; such a row can still be matched against,
  -- it just cannot be regenerated.
  storage_key text,
  created_by uuid null references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);

comment on table public.item_appearances is
  'Per-organization visual fingerprints of catalog products, one row per enrolled '
  'photo. The mean of a product''s rows is computed on read, never stored. Consumed '
  'by the on-site helper to match a camera crop against the products known to be in '
  'the room. Never global: canonical_items is shared across tenants.';

-- Enrolling the same archived photo twice is a no-op. The scan archive is already
-- content-hash keyed, so a retry or a re-scan of identical bytes reuses one object,
-- and without this each replay would add a duplicate exemplar and quietly weight
-- the average toward whichever photo happened to be sent most often.
create unique index if not exists item_appearances_source_photo_key
  on public.item_appearances (organization_id, canonical_item_id, embedding_model, storage_key)
  where storage_key is not null;

-- The helper's sync reads every exemplar for the products in one room, for the
-- current model only.
create index if not exists item_appearances_org_item_model_idx
  on public.item_appearances (organization_id, canonical_item_id, embedding_model);

-- The retention cron asks "is this object still load-bearing?" per key.
create index if not exists item_appearances_storage_key_idx
  on public.item_appearances (storage_key)
  where storage_key is not null;

alter table public.item_appearances enable row level security;

-- Readable by the org so setup can show coverage ("the camera can recognise 12 of
-- the 19 things in this room"). Writable only by trusted server code: an embedding
-- is a derived artifact, and a member who could insert a crafted vector could make
-- the camera attribute stock movements to the wrong product.
-- `drop ... if exists` first because `create policy` has no IF NOT EXISTS and the
-- file must stay re-runnable (matches 20260811173958).
drop policy if exists item_appearances_select on public.item_appearances;
create policy item_appearances_select on public.item_appearances
  for select to authenticated
  using (organization_id = public.current_organization_id());

-- `authenticated` named explicitly: this project default-grants ALL on new public
-- tables, so revoking only public/anon would leave members with INSERT/UPDATE/
-- DELETE. RLS would still refuse them, but grants should not depend on a policy.
revoke all on table public.item_appearances from public, anon, authenticated;
grant select on table public.item_appearances to authenticated;
grant select, insert, update, delete on table public.item_appearances to service_role;

notify pgrst, 'reload schema';

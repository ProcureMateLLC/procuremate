-- 0101_fk_indexes_and_trgm_schema.sql
-- Two advisor cleanups bundled into one migration.
--
-- Part A — covering indexes for unindexed foreign keys.
--   The camera-agent tables (0088–0095) post-date the FK-indexing pass (0038),
--   so their org/camera/agent FKs were never covered. Without a covering index a
--   FK lookup (and any cascading delete of the parent) does a seq scan. Tables are
--   currently near-empty, so creation is instant and lock-free; plain CREATE INDEX
--   (not CONCURRENTLY) is fine and keeps this migration transactional.
--
-- Part B — move pg_trgm out of the public schema (advisor 0014_extension_in_public).
--   pg_trgm was installed in public. We relocate it to the dedicated `extensions`
--   schema (where pgcrypto / uuid-ossp already live). The two GIN trgm indexes
--   reference gin_trgm_ops by OID, so they stay valid across the move. The three
--   SECURITY DEFINER functions that call similarity() are pinned to
--   `search_path = public`; once pg_trgm leaves public they could no longer resolve
--   similarity(), so we widen their path to `public, extensions`.

-- Part A -----------------------------------------------------------------------
create index if not exists agent_commands_camera_id_idx        on public.agent_commands(camera_id);
create index if not exists agent_commands_organization_id_idx  on public.agent_commands(organization_id);
create index if not exists agents_organization_id_idx          on public.agents(organization_id);
create index if not exists cameras_agent_ref_idx               on public.cameras(agent_ref);
create index if not exists inference_results_agent_ref_idx     on public.inference_results(agent_ref);
create index if not exists inference_results_organization_id_idx on public.inference_results(organization_id);

-- Part B -----------------------------------------------------------------------
alter extension pg_trgm set schema extensions;

do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('items_in_location', 'match_inventory_item', 'search_inventory_fuzzy')
  loop
    execute format('alter function %s set search_path = public, extensions', r.sig);
  end loop;
end $$;

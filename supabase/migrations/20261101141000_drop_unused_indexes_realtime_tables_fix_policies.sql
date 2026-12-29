-- Schema hygiene from the 2026-10-28 read-only Supabase audit, part 1: unused
-- indexes, the unused Realtime publication tables, and the policies the
-- performance advisor flags. No data changes, and nothing here changes what any
-- role may read or write.
--
-- Indexes. Seven have had zero scans since statistics began (2026-04-26). The
-- eighth, vendors_org_idx, is scanned, but it is an exact duplicate of the
-- unique key vendors_organization_id_name_key (both are btree on
-- organization_id, name), so the planner uses the unique key for the same reads
-- at the same cost:
--   vendors_org_idx                    duplicate of vendors_organization_id_name_key
--   inventory_items_display_name_trgm  name searches filter by organization
--   rooms_name_trgm                    first, so the planner never picks these
--   canonical_items_name_idx           no query does full-text search on the
--   canonical_items_category_idx       catalog or filters it by category
--   vendors_tier_idx                   the tier-ordered read uses
--                                      vendors_in_universe_idx
--   invoices_extend_run_idx            index columns that nothing sets or reads
--   stock_requests_batch_idx           (extend_workflow_run_id, batch_id)
drop index if exists public.vendors_org_idx;
drop index if exists public.inventory_items_display_name_trgm;
drop index if exists public.rooms_name_trgm;
drop index if exists public.canonical_items_name_idx;
drop index if exists public.canonical_items_category_idx;
drop index if exists public.vendors_tier_idx;
drop index if exists public.invoices_extend_run_idx;
drop index if exists public.stock_requests_batch_idx;

-- Realtime. Nothing subscribes: no channel code in web, mobile, Desktop, the
-- Helper or devdash, no realtime.subscription rows and no replication slot. The
-- last subscriber was removed in #508 (2026-08-04). Add a table back only when
-- a client subscribes to it.
do $$
declare
  t text;
begin
  foreach t in array array['cameras', 'inventory_items', 'camera_events'] loop
    if exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime drop table public.%I', t);
    end if;
  end loop;
end $$;

-- Policies (advisor auth_rls_initplan). A bare auth.uid() in a policy is
-- re-evaluated for every row; wrapped in a scalar subquery the planner evaluates
-- it once per statement. The predicates are otherwise unchanged.
alter policy cameras_insert on public.cameras
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.is_owner_or_manager())
    and (
      (
        status = 'active'::public.camera_status_t
        and connection_type = any (array['webcam'::public.camera_connection_t, 'phone'::public.camera_connection_t])
        and frame_egress_acknowledged_at is not null
        and frame_egress_acknowledged_by = (select auth.uid())
      )
      or (
        status <> 'active'::public.camera_status_t
        and frame_egress_acknowledged_at is null
        and frame_egress_acknowledged_by is null
      )
    )
  );

alter policy vendors_insert on public.vendors
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.role_has_capability((select auth.uid()), 'vendor.manage'))
  );

alter policy vendors_update on public.vendors
  using (
    organization_id = (select public.current_organization_id())
    and (select public.role_has_capability((select auth.uid()), 'vendor.manage'))
  )
  with check (
    organization_id = (select public.current_organization_id())
    and (select public.role_has_capability((select auth.uid()), 'vendor.manage'))
  );

alter policy vendors_delete on public.vendors
  using (
    organization_id = (select public.current_organization_id())
    and (select public.role_has_capability((select auth.uid()), 'vendor.manage'))
  );

-- canonical_redirects (advisor multiple_permissive_policies): drop the
-- always-false ALL policy. Permissive policies are OR'ed, so `using (false)`
-- never granted anything; it only made every SELECT evaluate two policies. With
-- no INSERT, UPDATE or DELETE policy left, row security still refuses every
-- direct write, and merge_inventory_skus (SECURITY DEFINER) stays the only writer.
drop policy if exists canonical_redirects_no_direct_writes on public.canonical_redirects;

-- =============================================================================
-- Add public.cameras to the Realtime publication so the discovered-cameras
-- banner on /camera receives live INSERT/UPDATE/DELETE events from the
-- discovery agent..
-- =============================================================================

do $$
begin
  alter publication supabase_realtime add table public.cameras;
exception
  -- Re-running on a DB where the table is already in the publication is a no-op.
  when duplicate_object then null;
end $$;

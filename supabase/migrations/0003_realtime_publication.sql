-- =============================================================================
-- Enable Supabase Realtime broadcasts on tables the dashboard subscribes to.
-- The web app's inventory grid uses postgres_changes on inventory_items.
-- camera_events is also published so the dashboard event feed updates live.
-- =============================================================================

alter publication supabase_realtime add table public.inventory_items;
alter publication supabase_realtime add table public.camera_events;

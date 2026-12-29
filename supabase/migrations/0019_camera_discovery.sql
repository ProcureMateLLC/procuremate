-- =============================================================================
-- Camera discovery: extends cameras table with IP/MAC/ONVIF/agent columns,
-- makes label nullable for auto-discovered rows, and adds a unique index on
-- (org, ip). for the design.
-- =============================================================================

-- 1. Extend status enum with 'discovered'.
--    ALTER TYPE ... ADD VALUE is non-transactional in PG <12; PG 14+ allows it.
--    Use the IF NOT EXISTS form so reapplying is a no-op.
alter type camera_status_t add value if not exists 'discovered';

-- 2. New enum: how the camera was found.
do $$ begin
  create type camera_discovery_method_t as enum ('onvif', 'subnet', 'manual');
exception
  when duplicate_object then null;
end $$;

-- 3. New enum: outcome of one-shot credential auto-trial.
do $$ begin
  create type camera_credential_trial_t as enum ('attempted', 'failed_auth', 'failed_unreachable');
exception
  when duplicate_object then null;
end $$;

-- 4. Extend cameras table. Each ADD COLUMN is guarded.
alter table public.cameras
  add column if not exists ip_address           text,
  add column if not exists mac_address          text,
  add column if not exists rtsp_url             text,
  add column if not exists onvif_profile_token  text,
  add column if not exists onvif_service_url    text,
  add column if not exists device_info          jsonb,
  add column if not exists discovery_method     camera_discovery_method_t,
  add column if not exists credential_trial     camera_credential_trial_t,
  -- ID of the edge discovery agent that wrote/owns this row
  add column if not exists agent_id             text,
  add column if not exists discovered_at        timestamptz;

-- 5. Make label nullable so discovered rows can exist without a user name.
alter table public.cameras alter column label drop not null;

-- 6. One row per (org, ip) — protects against duplicate inserts on rescan.
create unique index if not exists cameras_org_ip_unique
  on public.cameras(organization_id, ip_address)
  where ip_address is not null;

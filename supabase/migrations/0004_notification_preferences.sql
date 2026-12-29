-- =============================================================================
-- Per-org notification preferences. Read by /api/cron/notifications.
-- Defaults: all alerts on, no daily summary.
-- =============================================================================

alter table organizations
  add column if not exists notify_low_stock boolean not null default true,
  add column if not exists notify_camera_offline boolean not null default true,
  add column if not exists notify_review_queue boolean not null default true,
  add column if not exists notify_daily_summary boolean not null default false;

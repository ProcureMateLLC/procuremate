-- =============================================================================
-- Adds address / tax_id / capacity / ai_auto_approve_threshold to organizations
-- so the Settings → Workspace and AI panes can persist their values.
-- =============================================================================

alter table public.organizations
  add column if not exists address text,
  add column if not exists tax_id text,
  add column if not exists capacity integer,
  add column if not exists ai_auto_approve_threshold numeric(3, 2) not null default 0.90
    check (ai_auto_approve_threshold between 0 and 1);

-- =============================================================================
-- 0050_vendor_universe_config
--
-- Stores the business profile used to seed and refresh each org's vendor
-- universe. Written by the onboarding agent once the user completes the
-- profile conversation. Read by the 6-month refresh cron to re-run discovery
-- with the same profile without re-asking the user.
-- =============================================================================

create table if not exists public.vendor_universe_config (
  organization_id  uuid primary key references public.organizations(id) on delete cascade,
  locations        text[] not null default '{}',
  what_they_buy    text[] not null default '{}',
  org_type         text,
  tax_status       text,
  last_discovered_at timestamptz,
  updated_at       timestamptz not null default now()
);

alter table public.vendor_universe_config enable row level security;

do $$ begin
  create policy "vu_config_select"
    on public.vendor_universe_config for select
    using (organization_id = current_organization_id());
exception when duplicate_object then null;
end $$;

do $$ begin
  create policy "vu_config_insert"
    on public.vendor_universe_config for insert
    with check (organization_id = current_organization_id());
exception when duplicate_object then null;
end $$;

do $$ begin
  create policy "vu_config_update"
    on public.vendor_universe_config for update
    using (organization_id = current_organization_id())
    with check (organization_id = current_organization_id());
exception when duplicate_object then null;
end $$;

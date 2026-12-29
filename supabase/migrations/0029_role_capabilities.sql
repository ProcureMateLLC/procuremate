-- =============================================================================
-- 0029_role_capabilities — forward-compat role capability gate + per-org settings.
-- MVP seed: all three roles have all capabilities. Q1 lands as a data-only UPDATE.
-- =============================================================================

create table role_capabilities (
  role        user_role_t not null,
  capability  text not null,
  granted     boolean not null default true,
  primary key (role, capability)
);

insert into role_capabilities (role, capability) values
  ('owner',   'inventory.create'),     ('manager', 'inventory.create'),     ('staff', 'inventory.create'),
  ('owner',   'inventory.adjust'),     ('manager', 'inventory.adjust'),     ('staff', 'inventory.adjust'),
  ('owner',   'inventory.soft_remove'),('manager', 'inventory.soft_remove'),('staff', 'inventory.soft_remove'),
  ('owner',   'invoice.confirm'),      ('manager', 'invoice.confirm'),      ('staff', 'invoice.confirm'),
  ('owner',   'vision.accept'),        ('manager', 'vision.accept'),        ('staff', 'vision.accept'),
  ('owner',   'conflict.resolve'),     ('manager', 'conflict.resolve'),     ('staff', 'conflict.resolve'),
  ('owner',   'recommendation.act'),   ('manager', 'recommendation.act'),   ('staff', 'recommendation.act'),
  ('owner',   'vendor.manage'),        ('manager', 'vendor.manage'),        ('staff', 'vendor.manage'),
  ('owner',   'settings.write'),       ('manager', 'settings.write'),       ('staff', 'settings.write');

create or replace function role_has_capability(p_user uuid, p_cap text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(rc.granted, false)
    from users u
    join role_capabilities rc on rc.role = u.role
   where u.id = p_user and rc.capability = p_cap
$$;

create table org_settings (
  organization_id  uuid not null references organizations(id) on delete cascade,
  key              text not null,
  value            jsonb not null,
  updated_at       timestamptz not null default now(),
  updated_by       uuid null references users(id) on delete set null,
  primary key (organization_id, key)
);

alter table org_settings enable row level security;
create policy org_settings_select on org_settings
  for select to authenticated using (organization_id = current_organization_id());
create policy org_settings_no_direct_writes on org_settings
  for all to authenticated using (false) with check (false);

create or replace function org_setting(p_org uuid, p_key text)
returns jsonb language sql stable as $$
  select value from org_settings where organization_id = p_org and key = p_key
$$;

-- Seed defaults for every existing org. Future org creation seeds via the bootstrap path.
insert into org_settings (organization_id, key, value)
select id, k, v
  from organizations
       cross join lateral (values
         ('vision.confidence_high_threshold',   '0.85'::jsonb),
         ('vision.confidence_medium_threshold', '0.60'::jsonb),
         ('recommendation.stale_window',        '"14 days"'::jsonb),
         ('recommendation.dismiss_resurface',   '"30 days"'::jsonb),
         ('optimization.default_mode',          '"smart"'::jsonb)
       ) as kv(k, v)
on conflict do nothing;

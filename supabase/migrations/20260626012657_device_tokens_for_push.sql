-- =============================================================================
-- device_tokens_for_push — Phase 3 mobile push: per-device push tokens,
-- RLS-scoped per tenant/user. Additive + idempotent (safe to re-run).
-- Applied to prod via MCP at version 20260626012657; this file reconciles the
-- repo with prod so db-migrations.yml is a no-op re-apply on merge.
-- =============================================================================

create table if not exists public.device_tokens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('ios','android','web')),
  token text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  constraint device_tokens_org_token_key unique (organization_id, token)
);

alter table public.device_tokens enable row level security;

drop policy if exists device_tokens_select_own_org on public.device_tokens;
create policy device_tokens_select_own_org on public.device_tokens
  for select using (organization_id = public.current_organization_id());

create index if not exists device_tokens_org_idx on public.device_tokens (organization_id);
create index if not exists device_tokens_user_idx on public.device_tokens (user_id);

-- Registration RPC: forces org/user from the session (never trusts the client),
-- per the SECURITY DEFINER p_org tenant-guard pattern. Writes go only through here.
create or replace function public.register_device_token(p_platform text, p_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_organization_id();
  v_user uuid := auth.uid();
begin
  if v_org is null or v_user is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_platform not in ('ios','android','web') then
    raise exception 'invalid platform';
  end if;
  insert into public.device_tokens (organization_id, user_id, platform, token)
  values (v_org, v_user, p_platform, p_token)
  on conflict (organization_id, token)
  do update set user_id = excluded.user_id, last_seen_at = now();
end;
$$;

revoke all on function public.register_device_token(text, text) from public, anon;
grant execute on function public.register_device_token(text, text) to authenticated;

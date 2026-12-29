-- Minimal stand-ins for the Supabase-managed auth + storage schemas our
-- migrations reference, so an ephemeral Postgres can apply migrations and run
-- the pgTAP suite without the full Supabase stack.
--
-- Unlike a static stub, auth.uid()/auth.jwt()/auth.role() READ the request.jwt
-- GUCs the way real Supabase does, so pgTAP tests can impersonate a user via
-- test_set_auth_uid() and exercise RLS for real. With no claim set they return
-- null/authenticated, which is also correct for a migration dry-run.

-- Match production's extension namespace so generated public types do not
-- accidentally advertise extension functions as application RPCs.
create schema if not exists extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists "pgcrypto" with schema extensions;
set search_path to public, extensions;

-- pgTAP installs into the `extensions` schema (Supabase convention). Put it
-- on the database search_path so the test suite's unqualified pgTAP
-- calls (plan(), ok(), is(), finish(), ...) resolve. Supabase provides this
-- schema + search_path out of the box; a bare Postgres does not.
alter database postgres set search_path to "$user", public, extensions;
-- Tests SET ROLE authenticated, then call pgTAP functions that live in the
-- extensions schema — the role needs USAGE there or the functions are invisible
-- ("function is(...) does not exist"). Supabase grants this by default.
grant usage on schema extensions to public;

create schema if not exists auth;
-- Columns mirror the subset of Supabase's auth.users that the pgTAP test helper
-- (supabase/tests/setup.sql → test_make_org) inserts into.
create table if not exists auth.users (
  id uuid primary key default uuid_generate_v4(),
  email text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  raw_app_meta_data jsonb default '{}'::jsonb,
  raw_user_meta_data jsonb default '{}'::jsonb,
  is_super_admin boolean default false,
  encrypted_password text
);

create or replace function auth.uid() returns uuid
  language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;

create or replace function auth.jwt() returns jsonb
  language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
  $$;

create or replace function auth.role() returns text
  language sql stable as $$
    -- Mirror real Supabase: prefer the flattened claim, then the role inside the
    -- JSON claims blob (what a service_role JWT / set_config('request.jwt.claims')
    -- provides), then default to 'authenticated'. Reading ONLY the flattened form
    -- made `request.jwt.claims = '{"role":"service_role"}'` invisible, so a
    -- service_role-guarded RPC (e.g. ai_credit_state after migration 20260801231032)
    -- wrongly denied its own pgTAP tests.
    select coalesce(
      nullif(current_setting('request.jwt.claim.role', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
      'authenticated'
    )
  $$;

-- Roles call auth.uid()/auth.jwt() while SET ROLE authenticated; they need USAGE
-- on the auth schema (Supabase grants this) or it's "permission denied for schema auth".
grant usage on schema auth to public;

create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz not null default now()
);
create table if not exists storage.objects (
  id uuid primary key default uuid_generate_v4(),
  bucket_id text references storage.buckets(id),
  name text,
  owner uuid,
  owner_id text,
  created_at timestamptz not null default now()
);
create or replace function storage.foldername(name text) returns text[]
  language sql immutable as $$
    select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1)-1]
  $$;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  -- Supabase's trusted server role bypasses RLS. Keep browser roles above
  -- restricted so tests still exercise their policies and explicit grants.
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

do $$ begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;

create or replace function public.rls_auto_enable() returns event_trigger
  language plpgsql as $$ begin return; end $$;

-- Replicate Supabase's broad role grants so the authenticated role can reach
-- tables/functions the migrations create. RLS still gates rows, and the gated
-- tables' explicit REVOKE FROM authenticated (migration 0031) still carves out
-- direct writes — these defaults apply to tables created AFTER this point
-- (i.e. by the migrations that run next), exactly like Supabase's setup.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

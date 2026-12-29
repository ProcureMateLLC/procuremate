-- supabase/tests/setup.sql
-- Sourced at the top of every pgTAP test. Installs the extension if missing
-- and exposes helper functions for setting up multi-tenant test fixtures.
create extension if not exists pgtap with schema extensions;

-- Helper: create an organization + owner user, return the org id.
-- Used by every test that needs a tenant.
create or replace function test_make_org(p_name text default 'TestOrg')
returns table (org_id uuid, user_id uuid)
language plpgsql as $$
declare
  v_org uuid;
  v_user uuid;
begin
  insert into organizations (name, vertical) values (p_name, 'other') returning id into v_org;
  v_user := gen_random_uuid();
  -- Insert a minimal stub into auth.users so the FK on public.users(id) is satisfied
  -- and auth.uid() returns a row when tests call gate-checked RPCs.
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_user, p_name || '@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_user, v_org, p_name || '@example.test', 'Test', 'owner');
  return query select v_org, v_user;
end $$;

-- Camera feature fixtures explicitly own paid camera capacity. General tenant
-- fixtures remain Starter so tests do not silently acquire Pro entitlements.
create or replace function test_make_camera_org(p_name text)
returns table (org_id uuid, user_id uuid)
language plpgsql as $$
declare v_org uuid; v_user uuid;
begin
  select o.org_id, o.user_id into v_org, v_user from test_make_org(p_name) o;
  update public.organizations set billing_status = 'active' where id = v_org;
  perform public.sync_billing_entitlements(v_org, 'pro', 5);
  return query select v_org, v_user;
end $$;

-- Helper: SET LOCAL the JWT claim so auth.uid() returns p_user.
-- Tests that exercise RPC gate logic must call this.
create or replace function test_set_auth_uid(p_user uuid)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claims',
    json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
end $$;

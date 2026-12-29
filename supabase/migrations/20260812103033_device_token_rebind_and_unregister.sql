-- A native push token may move between users or organizations when a shared
-- device is signed out and reassigned. Bind one presented token to exactly the
-- authenticated caller, and provide an authenticated teardown path that can
-- run before the mobile app removes its session.
--
-- Reversible: yes -- restore register_device_token from
-- 20260626012657_device_tokens_for_push.sql and drop unregister_device_token.
-- Live-table safety: yes -- function replacement plus token-scoped DML only;
-- no table rewrite or blocking index build.

create or replace function public.register_device_token(p_platform text, p_token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := public.current_organization_id();
  v_user uuid := auth.uid();
  v_token text := pg_catalog.btrim(p_token);
begin
  if v_org is null or v_user is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_platform not in ('ios', 'android', 'web') then
    raise exception 'invalid platform' using errcode = '22023';
  end if;
  if v_token is null or pg_catalog.char_length(v_token) < 16
     or pg_catalog.char_length(v_token) > 4096 then
    raise exception 'invalid token' using errcode = '22023';
  end if;

  -- Serialize mutations for this provider token so two tenant sessions cannot
  -- race a delete+insert and leave the same physical device bound twice.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_platform || ':' || v_token, 0)
  );

  delete from public.device_tokens
   where platform = p_platform
     and token = v_token;

  insert into public.device_tokens (organization_id, user_id, platform, token)
  values (v_org, v_user, p_platform, v_token);
end;
$$;

create or replace function public.unregister_device_token(p_platform text, p_token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_token text := pg_catalog.btrim(p_token);
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_platform not in ('ios', 'android', 'web') then
    raise exception 'invalid platform' using errcode = '22023';
  end if;
  if v_token is null or pg_catalog.char_length(v_token) < 16
     or pg_catalog.char_length(v_token) > 4096 then
    raise exception 'invalid token' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_platform || ':' || v_token, 0)
  );

  -- User scope is deliberate: cleanup still works if org membership changed,
  -- but one authenticated user can never remove another user's device binding.
  delete from public.device_tokens
   where user_id = v_user
     and platform = p_platform
     and token = v_token;
end;
$$;

revoke all on function public.register_device_token(text, text) from public, anon;
revoke all on function public.unregister_device_token(text, text) from public, anon;
grant execute on function public.register_device_token(text, text) to authenticated;
grant execute on function public.unregister_device_token(text, text) to authenticated;

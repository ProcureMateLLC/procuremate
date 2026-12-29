-- Explicit self-service requests only. This migration deletes no accounts and
-- schedules no deletion job. Fulfilment requires the release runbook's review.
create table public.account_deletion_requests (
  user_id uuid primary key references auth.users(id) on delete cascade,
  requested_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'processing', 'cancelled')),
  updated_at timestamptz not null default now()
);
create index account_deletion_queue_idx on public.account_deletion_requests(status, requested_at);
alter table public.account_deletion_requests enable row level security;
revoke all on public.account_deletion_requests from anon, authenticated;
grant select on public.account_deletion_requests to authenticated;
grant all on public.account_deletion_requests to service_role;
create policy account_deletion_read_self on public.account_deletion_requests
  for select to authenticated using (user_id = (select auth.uid()));

-- No target-user argument, no manager override, no dependency on organization,
-- role, subscription or onboarding. A user can only request their OWN deletion.
-- The auth-row lock serializes request/cancel operations, including first insert.
create function public.manage_own_account_deletion(p_action text, p_confirmation text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_request public.account_deletion_requests;
begin
  if v_user is null then raise exception 'forbidden: sign in to manage your account'; end if;
  perform 1 from auth.users where id = v_user for update;
  if not found then raise exception 'forbidden: sign in to manage your account'; end if;
  if p_action not in ('request', 'cancel') or p_action is null then
    raise exception 'invalid: choose request or cancel';
  end if;
  if p_action = 'request' and p_confirmation is distinct from 'DELETE MY ACCOUNT' then
    raise exception 'invalid: confirm that you want to delete your own account';
  end if;
  select * into v_request from public.account_deletion_requests where user_id = v_user;
  if v_request.status = 'processing' then
    raise exception 'conflict: deletion is already being processed';
  end if;
  if p_action = 'request' then
    insert into public.account_deletion_requests(user_id) values(v_user)
    on conflict (user_id) do update set status = 'pending', requested_at = now(), updated_at = now()
      where account_deletion_requests.status = 'cancelled';
  else
    update public.account_deletion_requests set status = 'cancelled', updated_at = now()
      where user_id = v_user and status = 'pending';
  end if;
  select * into v_request from public.account_deletion_requests where user_id = v_user;
  return jsonb_build_object('status', coalesce(v_request.status, 'none'),
    'requestedAt', v_request.requested_at);
end;
$$;
revoke all on function public.manage_own_account_deletion(text, text) from public, anon, authenticated;
grant execute on function public.manage_own_account_deletion(text, text) to authenticated;

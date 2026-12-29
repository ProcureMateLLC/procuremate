-- PM-679 only: ten-minute authorization state, not a source or credential store.
begin;
set local lock_timeout='3s';
create table public.mailbox_oauth_states (
 state_hash text primary key check(state_hash ~ '^[a-f0-9]{64}$'),
 organization_id uuid not null references public.organizations(id) on delete cascade,
 user_id uuid not null references public.users(id) on delete cascade,
 challenge text not null check(challenge ~ '^[A-Za-z0-9_-]{43}$'),
 consent jsonb not null,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp()+interval '10 minutes'
);
create index mailbox_oauth_expiry on public.mailbox_oauth_states(expires_at);
alter table public.mailbox_oauth_states enable row level security;
revoke all on public.mailbox_oauth_states from public,anon,authenticated,service_role;
comment on table public.mailbox_oauth_states is 'P31 ephemeral hashes/challenges/consent only; no OAuth credentials, email or provider message. No direct client access. P14 connection/token/job facility still required.';

create function public.begin_mailbox_oauth_v1(p_organization uuid,p_state_hash text,p_challenge text,p_consent jsonb)
returns void language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is null or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   where u.id=auth.uid() and u.organization_id=p_organization and u.role in ('owner','manager')
   and u.removed_at is null and o.deleted_at is null) then
  raise exception using errcode='42501',message='Mailbox operator unavailable';
 end if;
 if p_state_hash is null or p_state_hash!~'^[a-f0-9]{64}$' or p_challenge is null or p_challenge!~'^[A-Za-z0-9_-]{43}$'
   or p_consent is null or jsonb_typeof(p_consent) is distinct from 'object'
   or not(p_consent ?& array['version','folders','historyDays','purpose','retention','acknowledged'])
   or p_consent-array['version','folders','historyDays','purpose','retention','acknowledged']<>'{}'::jsonb
   or p_consent->>'version' is distinct from 'gmail-consent-v1'
   or p_consent->>'folders' is null or p_consent->>'folders' not in ('inbox','all_mail')
   or p_consent->'historyDays' is null or p_consent->'historyDays' not in ('0'::jsonb,'30'::jsonb,'90'::jsonb)
   or p_consent->>'purpose' is distinct from 'invoice_and_order_evidence'
   or p_consent->>'retention' is distinct from 'transient_body_retained_business_evidence'
   or p_consent->'acknowledged' is distinct from 'true'::jsonb then
  raise exception using errcode='22023',message='Invalid mailbox consent';
 end if;
 -- Short local lock bounds outstanding authorizations for one user, never an HTTP lease.
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(auth.uid()::text,679));
 delete from public.mailbox_oauth_states where expires_at<=clock_timestamp();
 if (select count(*) from public.mailbox_oauth_states where user_id=auth.uid())>=5 then
  raise exception using errcode='54000',message='Too many mailbox authorizations';
 end if;
 insert into public.mailbox_oauth_states(state_hash,organization_id,user_id,challenge,consent)
 values(p_state_hash,p_organization,auth.uid(),p_challenge,p_consent);
end $$;
create function public.consume_mailbox_oauth_v1(p_organization uuid,p_state_hash text,p_challenge text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_consent jsonb;
begin
 if auth.uid() is null or not exists(select 1 from public.users u join public.organizations o on o.id=u.organization_id
   where u.id=auth.uid() and u.organization_id=p_organization and u.role in ('owner','manager')
   and u.removed_at is null and o.deleted_at is null) then
  raise exception using errcode='42501',message='Mailbox operator unavailable';
 end if;
 delete from public.mailbox_oauth_states
  where state_hash=p_state_hash and challenge=p_challenge and organization_id=p_organization
   and user_id=auth.uid() and expires_at>clock_timestamp()
  returning consent into v_consent;
 if v_consent is null then raise exception using errcode='22023',message='Invalid mailbox authorization'; end if;
 return v_consent;
end $$;
revoke all on function public.begin_mailbox_oauth_v1(uuid,text,text,jsonb),public.consume_mailbox_oauth_v1(uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.begin_mailbox_oauth_v1(uuid,text,text,jsonb),public.consume_mailbox_oauth_v1(uuid,text,text) to authenticated;
commit;

\i supabase/tests/setup.sql
begin;
select no_plan();
select set_config('request.jwt.claim.role', 'service_role', true);

do $$
declare v_org uuid; v_owner uuid;
begin
  select org_id, user_id into v_org, v_owner from test_make_org('CameraSlotCredit');
  perform set_config('test.camera_credit.org', v_org::text, true);
  perform set_config('test.camera_credit.owner', v_owner::text, true);
  update public.organizations set billing_status = 'trialing',
    trial_ends_at = now() + interval '1 day', has_payment_method = false where id = v_org;
end $$;

create function pg_temp.credit() returns bigint language sql as $$
  select included_micros from public.ai_credit_state(current_setting('test.camera_credit.org')::uuid)
$$;
create function pg_temp.pay(p_invoice text, p_plan text, p_extra integer,
  p_start timestamptz default now() - interval '1 day',
  p_end timestamptz default now() + interval '29 days') returns void
language plpgsql as $$
begin
  insert into public.subscriptions (organization_id, stripe_subscription_id, status,
    current_period_start, current_period_end)
  values (current_setting('test.camera_credit.org')::uuid, 'sub_camera_credit', 'active', p_start, p_end)
  on conflict (stripe_subscription_id) do update set
    current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end;
  perform public.sync_paid_camera_credit(current_setting('test.camera_credit.org')::uuid,
    'sub_camera_credit', p_invoice, p_plan, p_extra, p_start, p_end);
end $$;

select is(pg_temp.credit(), 70000000::bigint, 'Starter trial receives exactly one slot plus base');
update public.organizations set has_payment_method = true
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 70000000::bigint, 'a card does not change Starter trial credit');
select public.sync_billing_entitlements(current_setting('test.camera_credit.org')::uuid, 'pro', 999);
select is(pg_temp.credit(), 90000000::bigint, 'Pro trial with a card and 999 selected extras gets one slot');
update public.organizations set has_payment_method = false
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 90000000::bigint, 'Pro trial without a card still receives one slot');
update public.organizations set billing_status = 'active'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 90000000::bigint, 'Pro includes its slot without paid-invoice evidence');
select is((select count(*) from public.subscriptions where organization_id =
  current_setting('test.camera_credit.org')::uuid), 0::bigint,
  'the Pro plan floor also applies to manually provisioned organizations without Stripe');
select is((select ai_included_micros from public.organizations where id =
  current_setting('test.camera_credit.org')::uuid), 90000000::bigint,
  'the compatibility column uses the same Pro floor');

select public.sync_billing_entitlements(current_setting('test.camera_credit.org')::uuid, 'starter', 0);
select pg_temp.pay('in_starter', 'starter', 0);
select is(pg_temp.credit(), 10000000::bigint, 'paid Starter retains its ten-dollar plan level');
select public.sync_billing_entitlements(current_setting('test.camera_credit.org')::uuid, 'pro', 2);
select is(pg_temp.credit(), 90000000::bigint,
  'selecting Pro after a paid Starter invoice raises the floor before the Pro invoice is paid');
insert into public.ai_credit_purchase (organization_id, amount_micros, stripe_session_id)
values (current_setting('test.camera_credit.org')::uuid, 100000000, 'cs_pro_floor');
insert into public.ai_call_log (organization_id, model, provider, kind, cost_micros, funded_by)
values (current_setting('test.camera_credit.org')::uuid, 'floor-prior', 'anthropic', 'chat', 40000000, 'included');
select public.record_ai_spend(current_setting('test.camera_credit.org')::uuid,
  'floor-test', 'anthropic', 'chat', 1, 1, 0, 0, 1000);
select is((select funded_by from public.ai_call_log where organization_id =
  current_setting('test.camera_credit.org')::uuid and model = 'floor-test'), 'included',
  'spend uses the Pro floor instead of drawing purchased credit above the old Starter allowance');
delete from public.ai_call_log where organization_id = current_setting('test.camera_credit.org')::uuid
  and model in ('floor-prior', 'floor-test');
delete from public.ai_credit_purchase where stripe_session_id = 'cs_pro_floor';

select lives_ok($$select pg_temp.pay('in_first', 'pro', 2)$$, 'a paid recurring invoice synchronizes');
select is(pg_temp.credit(), 210000000::bigint, 'paid Pro and two extras receive exact credit');
select pg_temp.pay('in_first', 'pro', 999);
select is(pg_temp.credit(), 210000000::bigint, 'replaying the same invoice cannot alter its paid quantity');
select public.sync_billing_entitlements(current_setting('test.camera_credit.org')::uuid, 'pro', 999);
select is(pg_temp.credit(), 210000000::bigint, 'mid-period unpaid increase grants no extra credit');
select public.sync_billing_entitlements(current_setting('test.camera_credit.org')::uuid, 'starter', 0);
select is(pg_temp.credit(), 210000000::bigint, 'mid-period downgrade retains already paid credit');
select pg_temp.pay('in_same_period_lower', 'pro', 0);
select is(pg_temp.credit(), 210000000::bigint, 'another paid invoice cannot retract the same-period allowance');
select pg_temp.pay('in_same_period_higher', 'pro', 3);
select is(pg_temp.credit(), 270000000::bigint, 'same-period paid increase raises the snapshot');
select pg_temp.pay('in_first', 'pro', 2);
select is(pg_temp.credit(), 270000000::bigint, 'older invoice replay cannot roll back a higher paid quantity');

-- Model renewal without waiting: the prior snapshot has ended. A newly paid
-- nonoverlapping period may decrease the entitlement, unlike an in-period edit.
update public.organizations set ai_credit_paid_period_start = now() - interval '31 days',
  ai_credit_paid_period_end = now() - interval '1 day'
  where id = current_setting('test.camera_credit.org')::uuid;
select pg_temp.pay('in_renewal', 'pro', 0);
select is(pg_temp.credit(), 90000000::bigint, 'a paid renewal applies the lower quantity');
select pg_temp.pay('in_old', 'pro', 999, now() - interval '31 days', now() - interval '1 day');
select is(pg_temp.credit(), 90000000::bigint, 'late expired invoice cannot restore an old allowance');
select pg_temp.pay('in_future', 'pro', 999, now() + interval '29 days', now() + interval '59 days');
select is(pg_temp.credit(), 90000000::bigint, 'prepaid future invoice does not grant credit early');
select pg_temp.pay('in_overlap', 'pro', 999, now() - interval '1 hour', now() + interval '30 days');
select is(pg_temp.credit(), 90000000::bigint, 'an overlapping period is not a renewal');
select pg_temp.pay('in_big', 'pro', 999);
select is(pg_temp.credit(), 60030000000::bigint, 'maximum paid quantity uses bigint arithmetic');

select throws_ok($$select pg_temp.pay('in_negative', 'pro', -1)$$,
  'P0001', 'invalid: unsupported paid camera credit', 'negative paid quantity is refused');
select throws_ok($$select pg_temp.pay('in_starter_extras', 'starter', 1)$$,
  'P0001', 'invalid: unsupported paid camera credit', 'Starter cannot carry paid extra cameras');
select function_privs_are('public', 'sync_paid_camera_credit',
  array['uuid','text','text','text','integer','timestamp with time zone','timestamp with time zone'],
  'authenticated', array[]::name[], 'members cannot forge a paid invoice');
select function_privs_are('public', 'sync_paid_camera_credit',
  array['uuid','text','text','text','integer','timestamp with time zone','timestamp with time zone'],
  'anon', array[]::name[], 'anonymous callers cannot forge a paid invoice');
select function_privs_are('public', 'sync_paid_camera_credit',
  array['uuid','text','text','text','integer','timestamp with time zone','timestamp with time zone'],
  'service_role', array['EXECUTE']::name[], 'only the trusted invoice writer receives execution');
select ok(not has_column_privilege('authenticated', 'public.organizations',
  'ai_credit_paid_extra_cameras', 'UPDATE'), 'tenant cannot directly edit credited camera quantity');
select function_privs_are('public', 'camera_ai_included_micros', array['public.organizations'],
  'authenticated', array[]::name[], 'the internal calculator is not a member RPC');
select throws_ok($$select public.sync_paid_camera_credit(
  current_setting('test.camera_credit.org')::uuid, 'sub_foreign', 'in_foreign',
  'pro', 999, now() - interval '1 day', now() + interval '29 days')$$,
  'P0001', 'conflict: paid invoice does not match the current subscription period',
  'a receipt must belong to the organization current subscription');
select set_config('request.jwt.claim.role', 'authenticated', true);
select throws_ok($$select public.sync_paid_camera_credit(
  current_setting('test.camera_credit.org')::uuid, 'sub_camera_credit', 'in_forged',
  'pro', 999, now() - interval '1 day', now() + interval '29 days')$$,
  'P0001', 'forbidden: only the paid invoice writer may synchronize camera credit',
  'the definer also explicitly rejects a non-service caller');
select set_config('request.jwt.claim.role', 'service_role', true);

-- Renewal window: Stripe starts the new period before it charges the renewal
-- invoice, and new evidence arrives only on invoice.paid. The last paid
-- evidence stays valid for 72 hours after its period end while the workspace
-- is active or past due.
update public.organizations set plan = 'pro', billing_status = 'active',
  ai_credit_paid_plan = 'pro', ai_credit_paid_extra_cameras = 2,
  ai_credit_paid_period_start = now() - interval '30 days',
  ai_credit_paid_period_end = now() - interval '1 hour'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 210000000::bigint,
  'paid extras stay credited between renewal and the renewal invoice being paid');
insert into public.ai_call_log (organization_id, model, provider, kind, cost_micros, funded_by)
values (current_setting('test.camera_credit.org')::uuid, 'grace-prior', 'anthropic', 'chat', 100000000, 'included');
insert into public.ai_credit_purchase (organization_id, amount_micros, stripe_session_id)
values (current_setting('test.camera_credit.org')::uuid, 50000000, 'cs_grace');
select public.record_ai_spend(current_setting('test.camera_credit.org')::uuid,
  'grace-test', 'anthropic', 'chat', 1, 1, 0, 0, 1000);
select is((select funded_by from public.ai_call_log where organization_id =
  current_setting('test.camera_credit.org')::uuid and model = 'grace-test'), 'included',
  'spend above the plan floor in the renewal window stays on included credit, not a purchased top-up');
delete from public.ai_call_log where organization_id = current_setting('test.camera_credit.org')::uuid
  and model in ('grace-prior', 'grace-test');
delete from public.ai_credit_purchase where stripe_session_id = 'cs_grace';
update public.organizations set billing_status = 'past_due'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 210000000::bigint,
  'a failed first renewal charge (past due) keeps the grace');
update public.organizations set billing_status = 'active',
  ai_credit_paid_period_start = now() - interval '33 days',
  ai_credit_paid_period_end = now() - interval '73 hours'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 90000000::bigint, 'the grace ends 72 hours after the paid period');
update public.organizations set billing_status = 'canceled',
  ai_credit_paid_period_start = now() - interval '30 days',
  ai_credit_paid_period_end = now() - interval '1 hour'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 90000000::bigint, 'a cancelled workspace gets no renewal grace');
update public.organizations set billing_status = 'active'
  where id = current_setting('test.camera_credit.org')::uuid;
select pg_temp.pay('in_renewed', 'pro', 1, now() - interval '1 hour', now() + interval '29 days');
select is(pg_temp.credit(), 150000000::bigint,
  'the paid renewal invoice still replaces the evidence kept through the grace');

-- Expiry is evaluated at read and spend time, even when no UPDATE fires.
update public.organizations set plan = 'pro', billing_status = 'active',
  ai_credit_paid_period_start = now() - interval '34 days',
  ai_credit_paid_period_end = now() - interval '4 days'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 90000000::bigint, 'expired paid evidence falls back to the Pro plan floor');
update public.organizations set billing_status = 'trialing', trial_ends_at = now() - interval '1 second'
  where id = current_setting('test.camera_credit.org')::uuid;
select is(pg_temp.credit(), 90000000::bigint, 'expired Pro trial keeps the included plan slot');
update public.organizations set plan = 'starter', billing_status = 'trialing',
  trial_ends_at = now() - interval '1 second', ai_credit_paid_period_start = now() - interval '31 days',
  ai_credit_paid_period_end = now() - interval '1 day'
  where id = current_setting('test.camera_credit.org')::uuid;
alter table public.organizations disable trigger guard_billing_plan_entitlements;
update public.organizations set ai_included_micros = 70000000
  where id = current_setting('test.camera_credit.org')::uuid;
alter table public.organizations enable trigger guard_billing_plan_entitlements;
select is(pg_temp.credit(), 10000000::bigint, 'expired trial ignores a stale cached trial allowance');
insert into public.ai_call_log (organization_id, model, provider, kind, cost_micros, funded_by)
values (current_setting('test.camera_credit.org')::uuid, 'test', 'anthropic', 'chat', 10000000, 'included');
insert into public.ai_credit_purchase (organization_id, amount_micros, stripe_session_id)
values (current_setting('test.camera_credit.org')::uuid, 25000000, 'cs_camera_credit');
select public.record_ai_spend(current_setting('test.camera_credit.org')::uuid,
  'test', 'anthropic', 'chat', 1, 1, 0, 0, 1000);
select is((select funded_by from public.ai_call_log where
  organization_id = current_setting('test.camera_credit.org')::uuid and cost_micros = 1000),
  'purchased', 'spend uses the same expired-trial allowance as the credit read');
select is((select purchased_granted_micros from public.ai_credit_state(
  current_setting('test.camera_credit.org')::uuid)), 25000000::bigint,
  'paid-slot changes never retract purchased top-up credit');
insert into public.ai_call_log (organization_id, model, provider, kind, cost_micros, funded_by, occurred_at)
values (current_setting('test.camera_credit.org')::uuid, 'test', 'anthropic', 'chat', 5000000,
  'included', (date_trunc('month', now() at time zone 'utc') at time zone 'utc') - interval '1 second');
select is((select included_used_micros from public.ai_credit_state(
  current_setting('test.camera_credit.org')::uuid)), 10000000::bigint,
  'paid invoice periods do not reset or replace calendar-month included spend accounting');

select * from finish();
rollback;

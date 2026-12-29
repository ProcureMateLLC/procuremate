\i supabase/tests/setup.sql
begin;
select no_plan();
insert into auth.users(id,email) values('d9400000-0000-4000-8000-000000000001','onboarding-trial-retry@example.test');
select set_config('request.jwt.claims','{"sub":"d9400000-0000-4000-8000-000000000001","email":"onboarding-trial-retry@example.test","role":"authenticated"}',true);
select test_set_auth_uid('d9400000-0000-4000-8000-000000000001');
-- test_set_auth_uid deliberately replaces the claims blob; restore the email a real signup carries.
select set_config('request.jwt.claims','{"sub":"d9400000-0000-4000-8000-000000000001","email":"onboarding-trial-retry@example.test","role":"authenticated"}',true);
select set_config('test.retry.org',create_org_with_locations('Bagel shop','restaurant',array['Dry storage'],'Restaurant','smart')::text,true);
select set_config('test.retry.end',(select trial_ends_at::text from organizations where id=current_setting('test.retry.org')::uuid),true);
select is(create_org_with_locations('Bagel shop','restaurant',array['Dry storage'],'Restaurant','smart'),current_setting('test.retry.org')::uuid,'retry returns the same workspace');
select is((select count(*)::integer from locations where organization_id=current_setting('test.retry.org')::uuid),1,'retry creates one default site/building');
select is((select count(*)::integer from rooms where organization_id=current_setting('test.retry.org')::uuid),1,'retry creates one monitoring area');
select is((select trial_ends_at::text from organizations where id=current_setting('test.retry.org')::uuid),current_setting('test.retry.end'),'retry cannot reset or extend the trial');
select ok((select trial_ends_at > now()+interval '29 days' and trial_ends_at <= now()+interval '30 days 1 second' from organizations where id=current_setting('test.retry.org')::uuid),'first-time signup uses the existing 30-day trial');
select is((select plan from organizations where id=current_setting('test.retry.org')::uuid),'starter','default signup never silently subscribes to Pro');
select * from finish();
rollback;

-- PM-350 — notifications tenant + per-user isolation. A leak here is a P0, so this
-- asserts the invariants directly against RLS, not just against app logic:
--   (a) a user sees their OWN notification;
--   (b) a user does NOT see another user's notification IN THE SAME ORG (per-user);
--   (c) a user does NOT see a notification in ANOTHER ORG (cross-org);
--   (d) an authenticated user cannot INSERT a notification at all — rows are written
--       only by trusted server seams through the service role.
--   (e) marking read cannot touch another user's row (the UPDATE policy is per-user).
\i supabase/tests/setup.sql
begin;
select plan(5);

-- Two orgs. Acme's owner is user A; a second Acme user C is added directly (as
-- postgres, bypassing RLS) so per-user isolation can be tested within one org. Beta's
-- owner is user B. One notification is written for each, as postgres.
do $$
declare
  v_acme uuid; v_acme_a uuid; v_beta uuid; v_beta_b uuid; v_acme_c uuid;
begin
  select org_id, user_id into v_acme, v_acme_a from test_make_org('notif_acme');
  select org_id, user_id into v_beta, v_beta_b from test_make_org('notif_beta');

  -- A second Acme member, C.
  v_acme_c := gen_random_uuid();
  insert into auth.users
    (id, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, encrypted_password)
    values (v_acme_c, 'notif_acme_c@example.test', now(), now(), '{}'::jsonb, '{}'::jsonb, false, '');
  insert into users (id, organization_id, email, name, role)
    values (v_acme_c, v_acme, 'notif_acme_c@example.test', 'Cara', 'manager');

  insert into notifications (organization_id, user_id, kind, title, href)
    values (v_acme, v_acme_a, 'request_asked', 'For A', '/requests'),
           (v_acme, v_acme_c, 'request_asked', 'For C', '/requests'),
           (v_beta, v_beta_b, 'request_asked', 'For B', '/requests');

  perform set_config('test.acme_a', v_acme_a::text, false);
  perform set_config('test.beta_org', v_beta::text, false);
  perform set_config('test.beta_b', v_beta_b::text, false);
end $$;

-- Authenticate as Acme's user A.
select test_set_auth_uid(current_setting('test.acme_a')::uuid);

-- (a) A sees their own notification.
select is(
  (select count(*)::int from notifications where title = 'For A'),
  1,
  '(a) a user sees their own notification'
);

-- (b) A cannot see C's notification, even though C is in the same org (per-user RLS).
select is(
  (select count(*)::int from notifications where title = 'For C'),
  0,
  '(b) a user cannot see another user''s notification in the same org'
);

-- (c) A cannot see Beta's notification (cross-org).
select is(
  (select count(*)::int from notifications where title = 'For B'),
  0,
  '(c) a notification never crosses an org'
);

-- (d) an authenticated user cannot mint a notification — there is no INSERT policy,
-- so even a self-scoped insert is denied (privilege denial, SQLSTATE 42501).
select throws_ok(
  $$insert into notifications (organization_id, user_id, kind, title, href)
    values (current_setting('test.beta_org')::uuid, current_setting('test.beta_b')::uuid,
            'request_asked', 'Sneaky', '/requests')$$,
  '42501',
  null,
  '(d) an authenticated user cannot INSERT a notification'
);

-- (e) A marking read a row that isn't theirs (C's, same org) affects zero rows — the
-- per-user UPDATE policy hides it, so read state can never be flipped for someone else.
-- (A data-modifying statement can't live in a subquery, so run it in a block and capture
-- the affected row count.)
do $$
declare v_n int;
begin
  update notifications set read_at = now() where title = 'For C';
  get diagnostics v_n = row_count;
  perform set_config('test.marked_c', v_n::text, false);
end $$;
select is(
  current_setting('test.marked_c')::int,
  0,
  '(e) a user cannot mark another user''s notification read'
);

select * from finish();
rollback;

\i supabase/tests/setup.sql
begin;
select plan(4);

-- The command allowlist is a security control: mobile_write_claim is reachable
-- with a tenant token, so a command must be admitted by the CHECK before the
-- seam can claim under it. This pins both directions — the item-create seam's
-- command is in, and arbitrary names are still out.
do $$
declare
  v_org   uuid;
  v_owner uuid;
begin
  select org_id, user_id into v_org, v_owner from test_make_org('ledger_item_create');
  perform set_config('test.lic.owner', v_owner::text, true);
end $$;

select test_set_auth_uid(current_setting('test.lic.owner')::uuid);

select lives_ok(
  $$ select public.mobile_write_claim('inventory_item_create', 'req-item-create-1') $$,
  'the room-scoped item-create seam can claim the ledger under its command'
);

-- A replay of the same key is honoured, not re-claimed.
select is(
  (select public.mobile_write_claim('inventory_item_create', 'req-item-create-1')),
  null,
  'a second claim of the same item-create key returns null instead of a new claim'
);

select lives_ok(
  $$ select public.mobile_write_complete(
       (select id from public.mobile_write_commits
         where command = 'inventory_item_create' and request_id = 'req-item-create-1'),
       '{"lines_applied": 2, "item_ids": []}'::jsonb
     ) $$,
  'the item-create claimant completes with its receipt'
);

select throws_ok(
  $$ select public.mobile_write_claim('made_up_command', 'req-item-create-2') $$,
  '23514',
  null,
  'an unlisted command still violates the allowlist check'
);

rollback;

\i supabase/tests/setup.sql
begin;
select plan(1);

do $$
declare
  o uuid; u uuid; l uuid; r uuid; a uuid; c uuid; item uuid; product uuid;
  approved uuid := gen_random_uuid(); undone uuid := gen_random_uuid();
  dismissed uuid := gen_random_uuid(); added uuid := gen_random_uuid(); original_change uuid;
begin
  perform set_config('request.jwt.claim.role', 'service_role', true);
  select org_id, user_id into o, u from test_make_camera_org('camera_acceptance_query');
  insert into locations(organization_id, name) values(o, 'Building') returning id into l;
  insert into rooms(organization_id, location_id, name)
    values(o, l, 'Pantry') returning id into r;
  insert into agents(organization_id, name, token_hash, status)
    values(o, 'Desktop', 'acceptance-query-test-token', 'online') returning id into a;
  insert into cameras(organization_id, label, connection_type, status, agent_ref, room_id,
    needs_credentials, frame_egress_acknowledged_at, frame_egress_acknowledged_by)
    values(o, 'Pantry', 'rtsp', 'active', a, r, false, now(), u) returning id into c;
  insert into canonical_items(canonical_name, vertical, category, unit_of_measure)
    values('Acme Test Water', 'other', 'supplies', 'bottle') returning id into product;
  insert into inventory_items(organization_id, room_id, canonical_item_id, display_name,
    quantity_on_hand, unit)
    values(o, r, product, 'Acme Test Water', 10, 'bottle') returning id into item;
  insert into inference_results(id, organization_id, camera_id, agent_ref, source_room_id,
    captured_at, status, reviewed_by, reviewed_at, summary) values
    (approved, o, c, a, r, now(), 'approved', u, now(), '{}'),
    (undone, o, c, a, r, now(), 'approved', u, now(), '{}'),
    (dismissed, o, c, a, r, now(), 'rejected', u, now(), '{}'),
    (added, o, c, a, r, now(), 'rejected', u, now(),
      '{"review_resolution":"added_to_room"}');
  insert into inventory_changes(organization_id, inventory_item_id, inference_result_id,
    source, quantity_delta, created_by)
    values(o, item, approved, 'camera', -1, u);
  insert into inventory_changes(organization_id, inventory_item_id, inference_result_id,
    source, quantity_delta, created_by)
    values(o, item, undone, 'camera', -1, u) returning id into original_change;
  insert into inventory_changes(organization_id, inventory_item_id, inference_result_id,
    source, quantity_delta, created_by, undo_of_change_id)
    values(o, item, undone, 'correction', 1, u, original_change);
  perform set_config('test.acceptance.org', o::text, true);
end $$;

-- Keep the query byte-identical to fixtures/camera/production-scorecard.md S9,
-- except for the three params values and this CREATE TEMP TABLE wrapper.
create temp table acceptance_counts as
-- S9. Stock changes and undos per decided camera card. Scope: the test org.
with params as (
  select current_setting('test.acceptance.org')::uuid as org,
         now() - interval '1 hour' as from_ts,
         now() + interval '1 hour' as to_ts
),
decided as (
  select r.id,
         case when r.summary ->> 'review_resolution' = 'added_to_room' then 'added to the room'
              when r.status = 'approved' then 'approved'
              when r.status = 'rejected' then 'dismissed'
              else 'other' end as state
  from public.inference_results r
  join params p on r.organization_id = p.org
  where r.reviewed_by is not null
    and r.reviewed_at >= p.from_ts and r.reviewed_at < p.to_ts
),
per_card as (
  select d.id, d.state,
         count(distinct c.id) as changes,
         count(distinct u.id) as undos
  from decided d
  left join public.inventory_changes c
    on c.inference_result_id = d.id and c.undo_of_change_id is null
  left join public.inventory_changes u on u.undo_of_change_id = c.id
  group by d.id, d.state
)
select state, changes as changes_per_card, undos as undos_per_card, count(*) as cards
from per_card
group by 1, 2, 3
order by 1, 2, 3;

select results_eq(
  'select * from acceptance_counts order by 1, 2, 3',
  $$values
    ('added to the room'::text, 0::bigint, 0::bigint, 1::bigint),
    ('approved'::text, 1::bigint, 0::bigint, 1::bigint),
    ('approved'::text, 1::bigint, 1::bigint, 1::bigint),
    ('dismissed'::text, 0::bigint, 0::bigint, 1::bigint)$$,
  'S9 counts original changes and undos separately and maps added-to-room decisions'
);
select * from finish();
rollback;

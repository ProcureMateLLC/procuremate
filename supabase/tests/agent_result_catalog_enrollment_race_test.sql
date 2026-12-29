\i supabase/tests/setup.sql
create extension if not exists dblink with schema extensions;
select plan(5);

-- Fixed, committed fixture: dblink sessions cannot observe rows held inside the
-- usual pgTAP rollback transaction. Cleanup runs before and after so a failed
-- prior test cannot make this one nondeterministic.
select extensions.dblink_connect(
  'race_setup',
  format('dbname=%L port=%s', current_database(), current_setting('port'))
);
select extensions.dblink_exec(
  'race_setup',
  $setup$
    set request.jwt.claim.role = 'service_role';
    delete from public.inference_results
     where organization_id = '93100000-0000-4000-8000-000000000001';
    delete from public.organizations
     where id = '93100000-0000-4000-8000-000000000001';
    delete from public.canonical_items
     where id = '93600000-0000-4000-8000-000000000001';

    insert into public.organizations (id, name, vertical, plan, paid_camera_count, billing_status)
    values (
      '93100000-0000-4000-8000-000000000001',
      'Atomic enrollment race',
      'other', 'pro', 5, 'active'
    );
    insert into public.locations (id, organization_id, name)
    values (
      '93200000-0000-4000-8000-000000000001',
      '93100000-0000-4000-8000-000000000001',
      'Race building'
    );
    insert into auth.users (id, email)
    values ('94100000-0000-4000-8000-000000000001', 'catalog-race@example.test')
    on conflict (id) do nothing;
    insert into public.users (id, organization_id, email, name, role)
    values ('94100000-0000-4000-8000-000000000001', '93100000-0000-4000-8000-000000000001',
      'catalog-race@example.test', 'Owner', 'owner');
    insert into public.cameras (
      id,
      organization_id,
      label,
      connection_type,
      status,
      needs_credentials,
      frame_egress_acknowledged_at,
      frame_egress_acknowledged_by
    ) values (
      '93500000-0000-4000-8000-000000000001',
      '93100000-0000-4000-8000-000000000001',
      'Race camera',
      'rtsp',
      'active',
      false,
      now(),
      '94100000-0000-4000-8000-000000000001'
    );
    insert into public.rooms (id, organization_id, location_id, name) values
    ('93300000-0000-4000-8000-000000000001', '93100000-0000-4000-8000-000000000001', '93200000-0000-4000-8000-000000000001', 'Race room');
  update public.cameras set room_id='93300000-0000-4000-8000-000000000001' where id='93500000-0000-4000-8000-000000000001';
    insert into public.zones (
      id,
      camera_id,
      organization_id,
      label,
      bounding_box
    ) values (
      '93800000-0000-4000-8000-000000000001',
      '93500000-0000-4000-8000-000000000001',
      '93100000-0000-4000-8000-000000000001',
      'Inventory area',
      '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb
    );
    insert into public.canonical_items (
      id,
      canonical_name,
      alt_names,
      vertical,
      category
    ) values (
      '93600000-0000-4000-8000-000000000001',
      'Race item',
      array[]::text[],
      'other',
      'supplies'
    );
    insert into public.inventory_items (
      id,
      organization_id,
      canonical_item_id,
      display_name,
      room_id,
      quantity_on_hand,
      removed_at
    ) values (
      '93700000-0000-4000-8000-000000000001',
      '93100000-0000-4000-8000-000000000001',
      '93600000-0000-4000-8000-000000000001',
      'Race item',
      '93300000-0000-4000-8000-000000000001',
      10,
      null
    );
    insert into public.org_settings (organization_id, key, value)
    values (
      '93100000-0000-4000-8000-000000000001',
      'vision.auto_apply_enabled',
      'true'::jsonb
    );
    insert into public.inference_results (
      id,
      camera_id,
      organization_id,
      source_room_id,
      captured_at,
      summary,
      deltas,
      status,
      monitoring_config_revision,
      source_monitoring_box,
      catalog_version,
      catalog_model,
      catalog_policy_id
    ) values (
      '93900000-0000-4000-8000-000000000001',
      '93500000-0000-4000-8000-000000000001',
      '93100000-0000-4000-8000-000000000001',
      '93300000-0000-4000-8000-000000000001',
      now(),
      '{"contract":"text-v1","event_type":"shelf_change"}'::jsonb,
      jsonb_build_array(jsonb_build_object(
        'class_name', 'Race item',
        'quantity', 2,
        'confidence', 0.99,
        'machine_corroborated', true,
        'event_evidence_verified', true,
        'quantity_basis', 'base_units'
      )),
      'pending',
      public.camera_monitoring_config_revision(
        '93300000-0000-4000-8000-000000000001',
        '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb
      ),
      '{"x":0.1,"y":0.2,"width":0.3,"height":0.4}'::jsonb,
      public.camera_catalog_version(
        '93100000-0000-4000-8000-000000000001',
        '93300000-0000-4000-8000-000000000001',
        'clip/test/race',
        'match-v1:test'
      ),
      'clip/test/race',
      'match-v1:test'
    );
  $setup$
);
select extensions.dblink_disconnect('race_setup');

select ok(
  pg_get_functiondef('camera_attribution.legacy_apply(uuid)'::regprocedure)
    ~* 'lock[[:space:]]+table[[:space:]]+public[.]inventory_items,[[:space:]]*public[.]item_appearances[[:space:]]+in[[:space:]]+share[[:space:]]+row[[:space:]]+exclusive[[:space:]]+mode',
  'the live gate takes a table lock that conflicts with catalog enrollment writes'
);

select extensions.dblink_connect(
  'race_enrollment',
  format('dbname=%L port=%s', current_database(), current_setting('port'))
);
select extensions.dblink_connect(
  'race_gate',
  format('dbname=%L port=%s', current_database(), current_setting('port'))
);
select extensions.dblink_exec('race_enrollment', 'begin');
select extensions.dblink_exec(
  'race_enrollment',
  $enroll$
    insert into public.item_appearances (
      id,
      organization_id,
      canonical_item_id,
      embedding,
      embedding_model,
      source,
      created_at
    ) values (
      '94000000-0000-4000-8000-000000000001',
      '93100000-0000-4000-8000-000000000001',
      '93600000-0000-4000-8000-000000000001',
      array_fill(0::real, array[64]),
      'clip/test/race',
      'item_photo',
      '2026-09-01T13:00:00.000Z'::timestamptz
    )
  $enroll$
);
select *
from extensions.dblink(
  'race_gate',
  $$select set_config('request.jwt.claim.role', 'service_role', false)$$
) as configured(value text);
select is(
  extensions.dblink_send_query(
    'race_gate',
    $$select public.apply_inference_result(
      '93900000-0000-4000-8000-000000000001'
    )$$
  ),
  1,
  'the gate request is dispatched while enrollment is uncommitted'
);
select pg_sleep(0.1);
select is(
  extensions.dblink_is_busy('race_gate'),
  1,
  'the gate waits for the concurrent appearance INSERT instead of missing its phantom'
);

select extensions.dblink_exec('race_enrollment', 'commit');
do $$
begin
  while extensions.dblink_is_busy('race_gate') = 1 loop
    perform pg_sleep(0.01);
  end loop;
end $$;
select *
from extensions.dblink_get_result('race_gate') as gated(result text);
-- Consume the terminal empty result before reusing this connection for cleanup.
select * from extensions.dblink_get_result('race_gate') as drained(result text);

select is(
  (
    select status
    from public.inference_results
    where id = '93900000-0000-4000-8000-000000000001'
  ),
  'needs_review',
  'after the concurrent enrollment commits, the stale result parks for review'
);
select is(
  (
    select quantity_on_hand
    from public.inventory_items
    where id = '93700000-0000-4000-8000-000000000001'
  ),
  10,
  'the concurrent enrollment race cannot auto-apply stale inventory'
);

select extensions.dblink_exec(
  'race_gate',
  $cleanup$
    delete from public.inference_results
     where organization_id = '93100000-0000-4000-8000-000000000001';
    delete from public.organizations
     where id = '93100000-0000-4000-8000-000000000001';
    delete from public.canonical_items
     where id = '93600000-0000-4000-8000-000000000001';
    delete from auth.users where id = '94100000-0000-4000-8000-000000000001';
  $cleanup$
);
select extensions.dblink_disconnect('race_enrollment');
select extensions.dblink_disconnect('race_gate');

select * from finish();

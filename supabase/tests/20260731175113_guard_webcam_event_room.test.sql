begin;
select plan(4);

select has_function(
  'public',
  'guard_camera_event_room',
  array[]::text[],
  'camera-event room reservation guard exists'
);
select has_trigger(
  'public',
  'camera_events',
  'guard_camera_event_room_insert',
  'camera-event room reservation trigger exists'
);
select function_privs_are(
  'public',
  'guard_camera_event_room',
  array[]::text[],
  'anon',
  array[]::text[],
  'anon cannot invoke camera-event room trigger function'
);
select function_privs_are(
  'public',
  'guard_camera_event_room',
  array[]::text[],
  'authenticated',
  array[]::text[],
  'authenticated cannot invoke camera-event room trigger function'
);

select * from finish();
rollback;

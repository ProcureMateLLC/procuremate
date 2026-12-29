begin;
select plan(8);

select has_function(
  'public',
  'guard_camera_inference_history',
  array[]::text[],
  'camera history deletion guard exists'
);
select has_trigger(
  'public',
  'cameras',
  'guard_camera_inference_history_delete',
  'camera history deletion trigger exists'
);
select function_privs_are(
  'public',
  'guard_camera_inference_history',
  array[]::text[],
  'anon',
  array[]::text[],
  'anon cannot invoke camera history trigger function'
);
select function_privs_are(
  'public',
  'guard_camera_inference_history',
  array[]::text[],
  'authenticated',
  array[]::text[],
  'authenticated cannot invoke camera history trigger function'
);

select has_function(
  'public',
  'guard_room_pending_inference',
  array[]::text[],
  'room pending-inference deletion guard exists'
);
select has_trigger(
  'public',
  'rooms',
  'guard_room_pending_inference_delete',
  'room pending-inference deletion trigger exists'
);
select function_privs_are(
  'public',
  'guard_room_pending_inference',
  array[]::text[],
  'anon',
  array[]::text[],
  'anon cannot invoke room pending-inference trigger function'
);
select function_privs_are(
  'public',
  'guard_room_pending_inference',
  array[]::text[],
  'authenticated',
  array[]::text[],
  'authenticated cannot invoke room pending-inference trigger function'
);

select * from finish();
rollback;

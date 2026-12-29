begin;
select plan(6);

select ok(
  pg_get_functiondef('public.guard_camera_inference_history()'::regprocedure)
    ~* 'camera_events',
  'camera deletion guard includes browser-webcam history'
);
select ok(
  pg_get_functiondef('public.guard_camera_room_assignment()'::regprocedure)
    ~* 'camera_events',
  'camera assignment guard includes browser-webcam review work'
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
select function_privs_are(
  'public',
  'guard_camera_room_assignment',
  array[]::text[],
  'anon',
  array[]::text[],
  'anon cannot invoke room assignment trigger function'
);
select function_privs_are(
  'public',
  'guard_camera_room_assignment',
  array[]::text[],
  'authenticated',
  array[]::text[],
  'authenticated cannot invoke room assignment trigger function'
);

select * from finish();
rollback;

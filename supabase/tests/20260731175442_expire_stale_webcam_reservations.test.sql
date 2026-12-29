begin;
select plan(5);

select has_index(
  'public',
  'camera_events',
  'camera_events_provisional_expiry_idx',
  'expired webcam reservations have a bounded cleanup index'
);
select ok(
  pg_get_functiondef('public.guard_camera_inference_history()'::regprocedure)
    ~* '10 minutes',
  'camera deletion expires abandoned webcam reservations'
);
select ok(
  pg_get_functiondef('public.guard_camera_room_assignment()'::regprocedure)
    ~* '10 minutes',
  'camera reassignment expires abandoned webcam reservations'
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
  'authenticated',
  array[]::text[],
  'authenticated cannot invoke room assignment trigger function'
);

select * from finish();
rollback;

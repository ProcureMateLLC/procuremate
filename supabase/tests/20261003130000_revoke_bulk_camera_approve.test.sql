begin;
select plan(2);

select hasnt_function(
  'public',
  'approve_high_confidence_events',
  array['uuid', 'numeric'],
  'the retired bulk-approve function was dropped (20261024061000)'
);
select is(
  (
    select count(*)::integer
      from public.camera_events e
     where e.status = 'needs_review'
       and case
             when jsonb_typeof(e.detections) = 'array' then jsonb_array_length(e.detections)
             else 0
           end = 0
  ),
  0,
  'no camera event is left waiting for review with nothing to review'
);

select * from finish();
rollback;

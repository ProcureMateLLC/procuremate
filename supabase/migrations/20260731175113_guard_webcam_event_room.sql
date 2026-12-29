-- Starting a reviewable camera event and changing its room assignment must use
-- the same camera -> room lock order. The event either reserves its source room
-- first, or waits for an assignment change and then fails cleanly.
create or replace function public.guard_camera_event_room()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1
    from public.cameras c
   where c.id = new.camera_id
     and c.organization_id = new.organization_id
   for update;
  if not found then
    raise exception 'conflict: camera is no longer available';
  end if;

  perform 1
    from public.rooms r
   where r.camera_id = new.camera_id
     and r.organization_id = new.organization_id
     and lower(r.name) not in ('unassigned', 'receiving')
   for key share;
  if not found then
    raise exception 'conflict: camera must remain assigned to a room during analysis';
  end if;

  return new;
end;
$$;

revoke execute on function public.guard_camera_event_room()
  from public, anon, authenticated;

drop trigger if exists guard_camera_event_room_insert on public.camera_events;
create trigger guard_camera_event_room_insert
before insert on public.camera_events
for each row
when (new.status = 'needs_review')
execute function public.guard_camera_event_room();

notify pgrst, 'reload schema';

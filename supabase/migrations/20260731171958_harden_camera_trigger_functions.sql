-- Trigger functions are invoked by Postgres itself and must not be exposed as
-- callable RPCs through PostgREST. PostgreSQL grants EXECUTE to PUBLIC on new
-- functions unless it is explicitly revoked.
revoke execute on function public.guard_room_camera_assignment()
  from public, anon, authenticated;
revoke execute on function public.guard_camera_activation()
  from public, anon, authenticated;

-- Cover the composite room -> camera organization foreign key. The partial
-- unique camera_id index enforces one-to-one assignment, while this index gives
-- FK checks the exact key order they need.
create index if not exists rooms_camera_id_organization_id_idx
  on public.rooms (camera_id, organization_id)
  where camera_id is not null;

notify pgrst, 'reload schema';

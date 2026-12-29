-- Approved on 2026-10-19: WS10-D6(a), track stock revisions only in
-- camera rooms, under the camera/CV migration PR authorization.
-- Reversal: restore public.track_camera_stock_revision from
-- 20260907222833_camera_starting_stock_review.sql in a forward migration.
-- This narrows hot-row contention and deadlock exposure to camera rooms; it
-- does not remove that exposure within camera rooms or alter existing state.
begin;
set local lock_timeout = '10s';

create or replace function public.track_camera_stock_revision() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op <> 'INSERT' and old.room_id is not null
     and exists (select 1 from public.cameras c
       where c.room_id=old.room_id and c.organization_id=old.organization_id) then
    insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
      select old.room_id,old.organization_id,1 where exists(select 1 from public.rooms where id=old.room_id)
      on conflict(room_id) do update set inventory_revision=camera_stock_state.inventory_revision+1;
  end if;
  if tg_op <> 'DELETE' and new.room_id is not null
     and (tg_op='INSERT' or new.room_id is distinct from old.room_id)
     and exists (select 1 from public.cameras c
       where c.room_id=new.room_id and c.organization_id=new.organization_id) then
    insert into public.camera_stock_state(room_id,organization_id,inventory_revision)
      values(new.room_id,new.organization_id,1)
      on conflict(room_id) do update set inventory_revision=camera_stock_state.inventory_revision+1;
  end if;
  return null;
end $$;
revoke all on function public.track_camera_stock_revision() from public,anon,authenticated;

notify pgrst, 'reload schema';
commit;

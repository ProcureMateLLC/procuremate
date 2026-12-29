-- 0111_restore_soft_remove_member.sql
--
-- Owners CAN remove (deactivate) a teammate again — but removal only ever
-- DISABLES ACCESS, it never deletes the account. This re-creates the gated
-- soft-remove RPC that 0110 dropped (sets removed_at + removed_by, preserves the
-- row and all attribution; current_organization_id()/owner-gated). It is the
-- ONLY remaining removal path: 0110's hard-DELETE policy stays dropped and the
-- raw UPDATE-removed_at bypass stays closed, so deactivation must go through this
-- gated RPC. As a SECURITY DEFINER function it bypasses the tightened UPDATE
-- policy, so it can set removed_at while raw user UPDATEs still cannot.

create or replace function remove_member(p_user uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := current_organization_id();
begin
  if v_org is null or not exists (select 1 from users where id = auth.uid() and role = 'owner') then
    raise exception 'forbidden: only owners can remove members';
  end if;
  if p_user = auth.uid() then
    raise exception 'cannot remove yourself';
  end if;
  -- Soft-disable: preserve the row + attribution, sever access via removed_at.
  update users
     set removed_at = now(), removed_by = auth.uid()
   where id = p_user and organization_id = v_org and removed_at is null;
end $$;

revoke all on function remove_member(uuid) from public, anon;
grant execute on function remove_member(uuid) to authenticated;

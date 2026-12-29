create or replace function reject_reorder_threshold(p_proposal uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if role_has_capability(auth.uid(), 'settings.write') is not true then
    raise exception 'forbidden: capability';
  end if;
  update reorder_threshold_proposals
     set status = 'rejected', decided_at = now(), decided_by = auth.uid()
   where id = p_proposal and organization_id = v_org and status = 'pending';
  if not found then
    raise exception 'forbidden: proposal not in org or not pending';
  end if;
end $$;
grant execute on function reject_reorder_threshold(uuid) to authenticated;
revoke execute on function reject_reorder_threshold(uuid) from anon, public;

-- PM-451: undo for applied count changes — the reversal that makes silent
-- camera auto-applies safe. An undo never erases history: it writes a NEW
-- 'correction' change row that exactly negates the original, linked to it by
-- undo_of_change_id, so the record stays honest ("the camera said 2 taken; a
-- person put that back").
--
-- Built as a general reversal on purpose (any inventory_changes row, not just
-- camera ones): the internal review queue and the customer clarification flow
-- (PM-476) both apply count changes and inherit this same undo. The UI decides
-- where to OFFER it; the function only decides what is safe.

-- The correction source keeps undo rows out of every consumption read:
-- burn-rate and par-tuning must not count a corrected phantom "take" as usage,
-- and a correction must never masquerade as a real take or delivery.
alter type inventory_change_source_t add value if not exists 'correction';

-- The linkage is a real column, not a notes convention, so single-undo is a
-- database guarantee (partial unique index) and consumption reads can pair a
-- correction with the row it reversed.
alter table inventory_changes
  add column if not exists undo_of_change_id uuid references inventory_changes(id);

create unique index if not exists inventory_changes_undo_of_change_id_key
  on inventory_changes (undo_of_change_id)
  where undo_of_change_id is not null;

comment on column inventory_changes.undo_of_change_id is
  'Set on a correction row: the change this row reverses (PM-451). At most one correction per change.';

create or replace function undo_inventory_change(p_change uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
  v_original inventory_changes%rowtype;
  v_on_hand integer;
  v_correction uuid;
begin
  if auth.uid() is null then
    raise exception 'forbidden: authentication required';
  end if;
  v_org := current_organization_id();
  if v_org is null then
    raise exception 'forbidden: caller has no organization';
  end if;

  -- Lock the original row: two concurrent undo clicks serialize here, and the
  -- second one sees the first one's correction below.
  select * into v_original
    from inventory_changes
   where id = p_change and organization_id = v_org
     for update;
  if not found then
    raise exception 'not found: change % does not exist in this organization', p_change;
  end if;

  if v_original.source = 'correction' then
    -- A wrong undo is fixed with a plain adjustment, not an undo chain that
    -- turns the ledger into a puzzle.
    raise exception 'conflict: a correction cannot be undone';
  end if;
  if v_original.transfer_id is not null then
    -- A transfer is two linked rows; reversing one leg alone would conjure or
    -- destroy stock. Move it back instead.
    raise exception 'conflict: a transfer leg cannot be undone';
  end if;
  if exists (
    select 1 from inventory_changes where undo_of_change_id = p_change
  ) then
    raise exception 'conflict: change already undone';
  end if;

  -- Reversing an addition removes stock that may have since been consumed.
  -- Refuse rather than drive the count negative — same rule as review edits.
  if v_original.quantity_delta > 0 then
    select quantity_on_hand into v_on_hand
      from inventory_items
     where id = v_original.inventory_item_id and organization_id = v_org
       for update;
    if not found then
      raise exception 'not found: inventory item for change %', p_change;
    end if;
    if v_on_hand < v_original.quantity_delta then
      raise exception 'conflict: removal exceeds quantity on hand';
    end if;
  end if;

  v_correction := public.apply_inventory_change(
    v_org,
    v_original.inventory_item_id,
    -v_original.quantity_delta,
    'correction',
    null::uuid,
    jsonb_build_object(
      'kind', 'undo_correction',
      'undo_of_change_id', v_original.id,
      'original_source', v_original.source
    )::text,
    auth.uid()
  );

  update inventory_changes
     set undo_of_change_id = v_original.id
   where id = v_correction;

  return v_correction;
end;
$$;

revoke execute on function undo_inventory_change(uuid) from public, anon;
grant execute on function undo_inventory_change(uuid) to authenticated;

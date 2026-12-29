-- Approved mobile location creation: claim, existing writer, and receipt commit
-- together, so an interrupted request cannot leave an orphaned claim or location.
alter table public.mobile_write_commits
  drop constraint mobile_write_commits_command_known;
alter table public.mobile_write_commits
  add constraint mobile_write_commits_command_known check (
    command in (
      'internal_transfer', 'receiving_check_in', 'invoice_approval',
      'inventory_item_create', 'building_create', 'room_create'
    )
  );

create or replace function public.create_mobile_location(
  p_command text,
  p_name text,
  p_request_id text,
  p_building_id uuid default null,
  p_address text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_name text := btrim(coalesce(p_name, ''));
  v_address text := nullif(btrim(coalesce(p_address, '')), '');
  v_claim uuid;
  v_id uuid;
  v_input jsonb;
  v_receipt jsonb;
begin
  if auth.uid() is null or v_org is null or not exists (
    select 1 from public.users where id = auth.uid()
      and organization_id = v_org and removed_at is null
      and role in ('owner', 'manager')
  ) then
    raise exception 'forbidden: only a manager can change locations';
  end if;
  if p_command is null or p_command not in ('building_create', 'room_create')
    or v_name = '' or length(v_name) > 120
    or length(coalesce(v_address, '')) > 500
    or (p_command = 'room_create' and (p_building_id is null or v_address is not null))
    or (p_command = 'building_create' and p_building_id is not null) then
    raise exception 'invalid: check the location details';
  end if;
  v_input := jsonb_build_object('command', p_command, 'name', v_name,
    'building_id', p_building_id, 'address', v_address);
  v_claim := public.mobile_write_claim(p_command, p_request_id);
  if v_claim is null then
    v_receipt := public.mobile_write_receipt(p_command, p_request_id);
    if v_receipt->'input' is distinct from v_input then
      raise exception 'conflict: this request already created a different location';
    end if;
    return v_receipt;
  end if;

  -- Existing writers remain the source of tenancy, duplicate-name, reserved-room,
  -- and actual location creation behavior. Any refusal rolls the claim back too.
  if p_command = 'room_create' then
    v_id := public.create_room(v_name, p_building_id);
  else
    v_id := public.create_building(v_name, v_address);
  end if;
  v_receipt := jsonb_build_object('id', v_id, 'input', v_input);
  perform public.mobile_write_complete(v_claim, v_receipt);
  return v_receipt;
end;
$$;

revoke all on function public.create_mobile_location(text, text, text, uuid, text) from public, anon;
grant execute on function public.create_mobile_location(text, text, text, uuid, text) to authenticated;
notify pgrst, 'reload schema';

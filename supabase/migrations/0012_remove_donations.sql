-- =============================================================================
-- Remove the donations feature end-to-end.
--
-- The donations CRUD pages were removed from the frontend in an earlier pass.
-- This migration drops everything in the database that supported them:
--   1. donations / donation_line_items tables (with their RLS + indexes)
--   2. inventory_changes.donor_name column
--   3. apply_inventory_change RPC's p_donor parameter
--   4. audit_action_t.donation_recorded enum value (and any rows using it)
--
-- Both tables are empty in production at the time of this migration; the
-- delete-then-drop sequence is safe.
-- =============================================================================

-- ----- 1. Tables, RLS, indexes -------------------------------------------

drop policy if exists "donation_line_items_select" on donation_line_items;
drop policy if exists "donation_line_items_write" on donation_line_items;
drop policy if exists "donations_select" on donations;
drop policy if exists "donations_write" on donations;

drop index if exists donation_line_items_item_idx;
drop index if exists donation_line_items_donation_idx;
drop index if exists donations_receiver_idx;
drop index if exists donations_org_idx;

drop table if exists donation_line_items;
drop table if exists donations;

-- ----- 2. inventory_changes.donor_name -----------------------------------

alter table inventory_changes drop column if exists donor_name;

-- ----- 3. apply_inventory_change without p_donor -------------------------

drop function if exists apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, text, uuid
);

create or replace function apply_inventory_change(
  p_org uuid,
  p_item uuid,
  p_delta integer,
  p_source inventory_change_source_t,
  p_camera_event uuid default null,
  p_notes text default null,
  p_user uuid default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_change_id uuid;
  v_key text;
begin
  if auth.uid() is not null and p_org <> current_organization_id() then
    raise exception 'forbidden: caller org does not match p_org';
  end if;

  if p_delta = 0 then
    raise exception 'quantity_delta must be non-zero';
  end if;

  v_key := p_source::text;

  update inventory_items
     set quantity_on_hand = quantity_on_hand + p_delta,
         source_breakdown = case
           when p_delta > 0 then
             jsonb_set(
               source_breakdown,
               array[v_key],
               to_jsonb(coalesce((source_breakdown->>v_key)::int, 0) + p_delta),
               true
             )
           else source_breakdown
         end,
         last_updated_at = now()
   where id = p_item and organization_id = p_org;

  if not found then
    raise exception 'inventory_items % not found in organization %', p_item, p_org;
  end if;

  insert into inventory_changes (
    organization_id, inventory_item_id, camera_event_id,
    source, quantity_delta, notes, created_by
  ) values (
    p_org, p_item, p_camera_event, p_source, p_delta, p_notes, p_user
  ) returning id into v_change_id;

  return v_change_id;
end;
$$;

revoke execute on function apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
) from public, anon;
grant execute on function apply_inventory_change(
  uuid, uuid, integer, inventory_change_source_t, uuid, text, uuid
) to authenticated;

-- ----- 4. Drop donation_recorded from audit_action_t ---------------------
-- Postgres can't drop a single enum value; rebuild the type. The
-- audit_log_write() function references audit_action_t in its signature, so
-- it has to be dropped and recreated alongside the type swap.

delete from audit_log where action = 'donation_recorded';

drop function if exists audit_log_write(
  uuid, uuid, text, audit_action_t, text, text, jsonb
);

create type audit_action_t__new as enum (
  'org_settings_updated',
  'monitoring_paused',
  'monitoring_resumed',
  'ai_cap_changed',
  'notification_prefs_updated',
  'team_member_invited',
  'team_member_removed',
  'team_role_changed',
  'camera_added',
  'camera_deleted',
  'zone_added',
  'zone_deleted',
  'inventory_item_deleted',
  'bulk_inventory_action',
  'invoice_uploaded',
  'review_event_decided'
);

alter table audit_log
  alter column action type audit_action_t__new
  using action::text::audit_action_t__new;

drop type audit_action_t;
alter type audit_action_t__new rename to audit_action_t;

create or replace function audit_log_write(
  p_org uuid,
  p_actor uuid,
  p_actor_email text,
  p_action audit_action_t,
  p_target_type text default null,
  p_target_id text default null,
  p_metadata jsonb default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
begin
  if auth.uid() is not null then
    if p_org <> current_organization_id() then
      raise exception 'forbidden: caller org does not match p_org';
    end if;
    if p_actor is not null and p_actor <> auth.uid() then
      raise exception 'forbidden: cannot log on behalf of another user';
    end if;
  end if;

  if p_actor is not null and not exists (
    select 1 from users u where u.id = p_actor and u.organization_id = p_org
  ) then
    raise exception 'actor % is not a member of org %', p_actor, p_org;
  end if;

  insert into audit_log (
    organization_id, actor_user_id, actor_email, action,
    target_type, target_id, metadata
  ) values (
    p_org, p_actor, p_actor_email, p_action,
    p_target_type, p_target_id, p_metadata
  ) returning id into v_id;
  return v_id;
end;
$$;

revoke execute on function audit_log_write(
  uuid, uuid, text, audit_action_t, text, text, jsonb
) from public, anon;
grant execute on function audit_log_write(
  uuid, uuid, text, audit_action_t, text, text, jsonb
) to authenticated;

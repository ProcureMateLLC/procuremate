-- =============================================================================
-- Foundation Spec v2 §9 — audit completeness, part 2 of 2 (automatic capture).
--
-- A single generic AFTER INSERT/UPDATE trigger captures EVERY write to the
-- customer-data tables — regardless of whether it came through an RPC, the
-- service role, or (in theory) a direct write. This is why capture is a trigger,
-- not per-call-site audit(): it cannot be forgotten.
--
--   action:   insert | update | soft_delete (removed_at/deleted_at null→set)
--   table:    TG_TABLE_NAME
--   row_id:   NEW.id
--   org_id:   NEW.organization_id
--   actor:    auth.uid()  (null for service-role / system writes)
--   role:     the actor's role at write time
--   source:   transaction-local GUC app.audit_source, default 'api'
--
-- The audit insert is wrapped so an audit failure NEVER blocks the underlying
-- write (availability > audit completeness on the hot path).
--
-- inventory_changes is intentionally NOT audited here — it is itself the
-- append-only inventory mutation ledger; auditing it would duplicate every delta.
-- canonical_items / role_capabilities (global catalogs) and chat_* (user content)
-- are out of scope for tenant-write auditing.
-- =============================================================================

create or replace function tr_audit_row()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_action  audit_action_t;
  v_oldj    jsonb;
  v_newj    jsonb := to_jsonb(NEW);
  v_source  audit_source_t;
  v_actor   uuid := auth.uid();
begin
  if TG_OP = 'INSERT' then
    v_action := 'insert';
  else
    v_oldj := to_jsonb(OLD);
    if (v_newj ? 'removed_at'
        and v_oldj ->> 'removed_at' is null and v_newj ->> 'removed_at' is not null)
       or (v_newj ? 'deleted_at'
        and v_oldj ->> 'deleted_at' is null and v_newj ->> 'deleted_at' is not null) then
      v_action := 'soft_delete';
    else
      v_action := 'update';
    end if;
  end if;

  begin
    v_source := coalesce(nullif(current_setting('app.audit_source', true), ''), 'api')::audit_source_t;
  exception when others then
    v_source := 'api';
  end;

  begin
    insert into audit_log (
      organization_id, actor_user_id, action, target_type, target_id, source, actor_role
    ) values (
      (v_newj ->> 'organization_id')::uuid,
      v_actor,
      v_action,
      TG_TABLE_NAME,
      v_newj ->> 'id',
      v_source,
      (select role from users where id = v_actor)
    );
  exception when others then
    -- Never block the underlying write on an audit failure.
    null;
  end;

  return NEW;
end $$;

-- Attach to the customer-data tables that carry id + organization_id.
do $$
declare
  t text;
  tables text[] := array[
    'inventory_items', 'recommendations', 'invoices', 'camera_events',
    'vendors', 'vendor_prices', 'cameras', 'zones', 'inventory_conflicts',
    'reorder_threshold_proposals', 'invitations', 'users', 'discrepancies'
  ];
begin
  foreach t in array tables loop
    execute format('drop trigger if exists trg_audit_row on %I', t);
    execute format(
      'create trigger trg_audit_row after insert or update on %I
         for each row execute function tr_audit_row()', t
    );
  end loop;
end $$;

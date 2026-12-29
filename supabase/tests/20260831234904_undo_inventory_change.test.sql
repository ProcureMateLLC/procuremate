-- undo_inventory_change (20260831231500) — PM-451's reversal. An undo writes a
-- NEW 'correction' row negating the original (linked by undo_of_change_id),
-- never edits or deletes history, can only happen once per change, and refuses
-- the cases where a reversal would lie (corrections, transfer legs, stock that
-- is no longer there).
\i supabase/tests/setup.sql
begin;
select plan(10);

select has_function(
  'public', 'undo_inventory_change', array['uuid'],
  'the undo RPC exists'
);

-- The ledger gained the linkage column and its single-undo guarantee.
select has_column(
  'public', 'inventory_changes', 'undo_of_change_id',
  'corrections carry a real linkage column, not a notes convention'
);

select ok(
  exists (
    select 1 from pg_indexes
     where schemaname = 'public'
       and indexname = 'inventory_changes_undo_of_change_id_key'
       and indexdef ~* 'unique'
       and indexdef ~* 'where.*undo_of_change_id is not null'
  ),
  'at most one correction per change, enforced by a partial unique index'
);

-- The correction source exists so consumption reads can exclude undo rows.
select ok(
  exists (
    select 1
      from pg_enum e
      join pg_type t on t.oid = e.enumtypid
     where t.typname = 'inventory_change_source_t'
       and e.enumlabel = 'correction'
  ),
  'inventory_change_source_t has the correction value'
);

-- Tenant boundary: the caller's org, resolved server-side, never a parameter.
select ok(
  pg_get_functiondef('public.undo_inventory_change(uuid)'::regprocedure)
    ~* 'current_organization_id[(][)]',
  'the undo is scoped to the caller''s organization'
);

-- It reverses through the one shared writer, never a bare update.
select ok(
  pg_get_functiondef('public.undo_inventory_change(uuid)'::regprocedure)
    ~* 'apply_inventory_change',
  'the reversal goes through apply_inventory_change'
);

-- Race safety: the original row is locked before the already-undone check.
select ok(
  pg_get_functiondef('public.undo_inventory_change(uuid)'::regprocedure)
    ~* 'for update',
  'the original change is locked before deciding'
);

-- The refusals that keep the ledger honest.
select ok(
  pg_get_functiondef('public.undo_inventory_change(uuid)'::regprocedure)
    ~* 'a correction cannot be undone',
  'an undo cannot itself be undone'
);
select ok(
  pg_get_functiondef('public.undo_inventory_change(uuid)'::regprocedure)
    ~* 'a transfer leg cannot be undone',
  'transfer legs are refused — moving back is a transfer, not an undo'
);
select ok(
  pg_get_functiondef('public.undo_inventory_change(uuid)'::regprocedure)
    ~* 'removal exceeds quantity on hand',
  'reversing an addition refuses to drive the count negative'
);

select * from finish();
rollback;

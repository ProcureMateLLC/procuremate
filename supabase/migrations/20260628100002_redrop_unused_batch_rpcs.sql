-- 20260628100002_redrop_unused_batch_rpcs.sql
--
-- 0106/0107 collided with another pair of migrations that had already claimed
-- those version numbers (PR #275 was merged with stale version prefixes), so
-- the duplicate-version repair renamed them to 20260628100000/20260628100001,
-- placing them AFTER 0109_drop_unused_batch_rpcs.sql in replay order. On a
-- fresh `supabase db reset`, 0109's drops now run before these files (re)create
-- the six unused batch RPCs, resurrecting them locally. This migration re-runs
-- 0109's cleanup verbatim so a fresh replay ends up in the same state as prod
-- (where 0106/0107/0109 were already applied, in the correct order, months
-- ago). Idempotent (`drop function if exists`); a no-op on prod, which never
-- sees these functions exist after this point either way.

drop function if exists bulk_apply_transfers(jsonb);
drop function if exists bulk_create_inventory_items(jsonb);
drop function if exists bulk_upsert_vendor_prices(jsonb);
drop function if exists engine_set_verdicts(uuid, jsonb);
drop function if exists engine_update_rec_urgencies(uuid, jsonb);
drop function if exists bulk_propose_reorder_thresholds(jsonb);

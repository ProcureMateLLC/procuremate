-- 0109_drop_unused_batch_rpcs.sql
--
-- Dead-code cleanup. 0106/0107 added eight batch RPCs, but on rewiring only two
-- (bulk_update_inventory_metadata, bulk_soft_remove_inventory_items) turned out
-- to be a faithful fit — every other call site needs partial-success or per-item
-- side effects an atomic batch can't preserve (bulk-transfer tallies failures;
-- bulk-insert/chat-confirm set per-item unit/category; find-prices is resilient
-- and returns a per-offer shape; the buy-agent sweeps continue past failures and
-- interleave LLM reason generation). The other six were never wired, so drop them
-- rather than leave unused SECURITY DEFINER functions on prod. See
-- docs/superpowers/specs/2026-06-28-batch-rpcs-for-n-plus-1.md.

drop function if exists bulk_apply_transfers(jsonb);
drop function if exists bulk_create_inventory_items(jsonb);
drop function if exists bulk_upsert_vendor_prices(jsonb);
drop function if exists engine_set_verdicts(uuid, jsonb);
drop function if exists engine_update_rec_urgencies(uuid, jsonb);
drop function if exists bulk_propose_reorder_thresholds(jsonb);

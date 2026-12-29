-- Schema hygiene from the 2026-10-28 read-only Supabase audit, part 2: drop
-- functions nothing calls. Each was checked on 2026-10-28, 2026-10-31 and
-- 2026-11-01 (after #1164's 85 migrations): no caller in web, mobile, Desktop,
-- the Helper, scripts or the internal devdash; no database function, trigger or
-- policy calls it (pg_depend and function bodies; revoke_agent only names
-- delete_camera_safely in a comment). Their pgTAP coverage is removed or
-- rewritten in the same change, and
-- supabase/tests/20261101141100_schema_hygiene.test.sql asserts they are gone.
--
-- Dead:
--   soft_delete_organization()        never wired; revoked in 20261028182500
--   active_user_count(uuid)           last caller removed 2026-07-06
--   create_org_from_onboarding(...)   replaced by create_org_with_locations
--   rec_lifecycle_approve(uuid)       routes deleted 2026-07-22; approving here
--   rec_lifecycle_cancel(uuid, text)  skipped the spend record the app writes
-- Superseded or never wired (only tests called them):
--   ensure_room_qr_token, regenerate_room_qr_token, set_room_qr_enabled and
--     their helper room_qr_new_token: room-QR management writes rooms directly
--     since 2026-09-07 (lib/room-qr/manage.ts); revoked from clients 2026-10-23
--   retailer_connection_upsert(text, text, text): replaced by
--     retailer_connection_upsert_for_org on 2026-10-23
--   reorder_buildings, reorder_rooms: drag-to-reorder removed 2026-08-19
--   restock_projection_for_org: its /api/restock route was deleted 2026-08-19
--   set_org_par_config: onboarding writes those two columns directly
--   advance_onboarding_status: create_org_with_locations sets the status
--   cancel_request: no route ever called it
--   engine_expire_stale, engine_recreate_dismissed, engine_resurface_snoozed:
--     never wired to a cron or route
--   delete_camera_safely: compatibility shim for builds before 2026-09-20
--
-- Kept on purpose: purge_deleted_organizations (service role only, the tenant
-- deletion path), begin_camera_stock_review and the two-argument
-- commit_camera_stock_review (a rollback before 2026-10-22 still calls them),
-- camera_attribution.stage_action and legacy_approve (the camera owner's call),
-- and record_guest_tos_ack (waits on the guest-terms decision).
--
-- Merging applies this to production immediately; nothing running calls these.

drop function if exists public.soft_delete_organization();
drop function if exists public.active_user_count(uuid);
drop function if exists public.create_org_from_onboarding(text, public.vertical_t, text, text, text, text, text);
drop function if exists public.rec_lifecycle_approve(uuid);
drop function if exists public.rec_lifecycle_cancel(uuid, text);
drop function if exists public.ensure_room_qr_token(uuid);
drop function if exists public.regenerate_room_qr_token(uuid);
drop function if exists public.set_room_qr_enabled(uuid, boolean);
drop function if exists public.room_qr_new_token();
drop function if exists public.retailer_connection_upsert(text, text, text);
drop function if exists public.reorder_buildings(uuid[]);
drop function if exists public.reorder_rooms(uuid[]);
drop function if exists public.restock_projection_for_org(uuid, integer);
drop function if exists public.set_org_par_config(text, numeric);
drop function if exists public.advance_onboarding_status(public.onboarding_status_t);
drop function if exists public.cancel_request(uuid, uuid, uuid);
drop function if exists public.engine_expire_stale(uuid);
drop function if exists public.engine_recreate_dismissed(uuid);
drop function if exists public.engine_resurface_snoozed();
drop function if exists public.delete_camera_safely(uuid);

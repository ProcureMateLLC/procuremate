-- =============================================================================
-- Location System v2 — Stage 3/7: audit-lifecycle action values.
-- (docs/specs/location-system-v2.md — "Audit-lifecycle" outstanding item.)
--
-- Structure edits to the Location (building) and Room tiers are admin-only and,
-- like camera/zone/team mutations, must leave an audit trail. The TypeScript
-- AuditAction union (apps/web/lib/audit/log.ts) gains these in lockstep; without
-- the matching Postgres enum values the audit() calls from the buildings/rooms
-- routes would throw "invalid input value for enum audit_action_t".
--
-- Mirrors 0021's idiom: enum additions live in their own migration and are not
-- used in the same transaction (the values are referenced later, at RPC call
-- time, from the API routes).
-- =============================================================================

alter type audit_action_t add value if not exists 'building_created';
alter type audit_action_t add value if not exists 'building_renamed';
alter type audit_action_t add value if not exists 'building_deleted';
alter type audit_action_t add value if not exists 'room_created';
alter type audit_action_t add value if not exists 'room_renamed';
alter type audit_action_t add value if not exists 'room_deleted';
alter type audit_action_t add value if not exists 'room_moved';
alter type audit_action_t add value if not exists 'room_camera_set';

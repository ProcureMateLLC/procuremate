-- =============================================================================
-- Add the 4 camera-claim audit actions to audit_action_t. The TypeScript
-- AuditAction union (apps/web/lib/audit/log.ts) was updated in the claim/
-- dismiss server actions, but the Postgres enum wasn't. Without these,
-- audit() calls from claimDiscoveredCameraAction / dismissDiscoveredCameraAction
-- throw at runtime with "invalid input value for enum audit_action_t".
-- =============================================================================

alter type audit_action_t add value if not exists 'camera_claim_denied';
alter type audit_action_t add value if not exists 'camera_claimed_from_discovery';
alter type audit_action_t add value if not exists 'camera_dismiss_denied';
alter type audit_action_t add value if not exists 'camera_discovery_dismissed';

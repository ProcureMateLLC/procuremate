import { createClient } from '@/lib/supabase/server';
import type { SessionContext } from '@/lib/auth/session';
import { logger } from '@/lib/logger';
import type { Json } from '@procuremate/shared-types/database.types';

/**
 * Server-side audit-log writer. Calls the audit_log_write() RPC.
 *
 * Best-effort: if the write fails we log the error and move on rather than
 * failing the user's mutation. The mutation that triggered the audit event
 * has already succeeded by the time we get here.
 *
 *   await audit(session, 'team_member_invited', {
 *     target_type: 'user',
 *     target_id: invitedUserId,
 *     metadata: { role },
 *   });
 */

export type AuditAction =
  | 'update'
  | 'org_settings_updated'
  | 'monitoring_paused'
  | 'monitoring_resumed'
  | 'ai_model_tier_changed'
  | 'notification_prefs_updated'
  | 'team_member_invited'
  | 'team_member_removed'
  | 'team_role_changed'
  | 'camera_added'
  | 'camera_deleted'
  | 'camera_removed'
  | 'camera_agent_revoked'
  | 'zone_added'
  | 'zone_deleted'
  | 'inventory_item_deleted'
  | 'bulk_inventory_action'
  | 'invoice_uploaded'
  | 'review_event_decided'
  | 'camera_claim_denied'
  | 'camera_claimed_from_discovery'
  | 'camera_dismiss_denied'
  | 'camera_discovery_dismissed'
  | 'building_created'
  | 'building_renamed'
  | 'building_deleted'
  | 'room_created'
  | 'room_renamed'
  | 'room_deleted'
  | 'room_moved'
  | 'room_camera_set'
  | 'request_created'
  | 'request_approved'
  | 'request_denied'
  | 'request_cancelled'
  | 'request_sent'
  | 'request_received';

export interface AuditOptions {
  target_type?: string;
  target_id?: string;
  metadata?: Record<string, unknown>;
}

export async function audit(
  session: SessionContext,
  action: AuditAction,
  opts: AuditOptions = {},
): Promise<void> {
  try {
    const supabase = await createClient();
    const { error } = await supabase.rpc('audit_log_write', {
      p_org: session.organizationId,
      p_actor: session.userId,
      p_actor_email: session.email,
      p_action: action,
      p_target_type: opts.target_type,
      p_target_id: opts.target_id,
      p_metadata: opts.metadata as Json | undefined,
    });
    if (error) {
      logger.warn('audit write failed', {
        action,
        error_message: error.message,
        organization_id: session.organizationId,
      });
    }
  } catch (err) {
    logger.warn('audit writer threw', { action, error: err });
  }
}

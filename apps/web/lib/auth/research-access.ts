import type { UserRole } from '@procuremate/shared-types';

/**
 * Single source of truth for who may run vendor price research.
 *
 * Research spends API budget (Tavily + Claude), so it is owner/manager only —
 * staff are excluded. Every research surface derives its gate from this one
 * predicate so they can never disagree (Foundation: one rule per decision):
 * the Buy-board sweep (`POST /api/buy/research`), the per-item rescan
 * (`POST /api/inventory/[id]/research`), and Mate's `find-savings` tool.
 *
 * Deliberately role-derived rather than read from the `role_capabilities`
 * table: the `recommendation.research` row (migration 0054) can be absent in a
 * given environment, and a missing seed row must NOT silently dead-end an owner
 * in Mate while the HTTP routes — which only check the role — still work (PM-247).
 */
export function canRunResearch(role: UserRole): boolean {
  return role !== 'staff';
}

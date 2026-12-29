/**
 * Honest, low-cost activity counts for a managed customer pilot.
 *
 * These are observed record counts, never invented hours/dollars saved or
 * inferred inventory usage. A failed query stays unavailable, not zero.
 * No service-role access: the caller's authenticated RLS still applies.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';
import { isoDaysAgo } from '@/lib/dates';

type Sb = Pick<SupabaseClient<Database>, 'from'>;

export interface PilotCount {
  value: number | null;
  label: string;
  explanation: string;
  href: string;
}

export interface PilotActivity {
  since: string;
  through: string;
  inventoryMovements: PilotCount;
  invoiceDocuments: PilotCount;
  requestLines: PilotCount;
}

function validatedCount(
  value: number | null,
  error: { message: string } | null,
  context: string,
  organizationId: string,
): number | null {
  if (error || value === null) {
    logger.error('pilot-activity: count unavailable', {
      organizationId,
      context,
      error: error?.message ?? 'Response did not include a count',
    });
    return null;
  }
  return value;
}

export async function loadPilotActivity(sb: Sb, organizationId: string): Promise<PilotActivity> {
  const since = isoDaysAgo(30);
  const through = new Date().toISOString();

  const [changes, invoices, requests] = await Promise.all([
    sb
      .from('inventory_changes')
      .select('id', { head: true, count: 'exact' })
      .eq('organization_id', organizationId)
      .gte('created_at', since),
    sb
      .from('invoices')
      .select('id', { head: true, count: 'exact' })
      .eq('organization_id', organizationId)
      .gte('created_at', since),
    sb
      .from('stock_requests')
      .select('id', { head: true, count: 'exact' })
      .eq('organization_id', organizationId)
      .gte('created_at', since),
  ]);

  return {
    since,
    through,
    inventoryMovements: {
      value: validatedCount(changes.count, changes.error, 'inventory_changes', organizationId),
      label: 'Stock change records',
      explanation:
        'Every recorded inventory change, including transfers and corrections. Not units consumed.',
      href: '/timeline',
    },
    invoiceDocuments: {
      value: validatedCount(invoices.count, invoices.error, 'invoices', organizationId),
      label: 'Invoice documents added',
      explanation:
        'Invoice or receipt records created, including drafts and unapproved documents. Not spend.',
      href: '/receiving',
    },
    requestLines: {
      value: validatedCount(requests.count, requests.error, 'stock_requests', organizationId),
      label: 'Supply request lines',
      explanation:
        'Individual request rows created, regardless of their current status. Not unique orders.',
      href: '/requests',
    },
  };
}

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ProviderKey } from './provider';
import { isOrderableRetailer, type RetailerKey } from './retailer';
import { logger } from '@/lib/logger';

export interface RetailerConnection {
  id: string;
  provider: ProviderKey;
  retailer: RetailerKey;
  status: 'active' | 'needs_reauth' | 'disabled';
  lastVerifiedAt: string | null;
}

type Sb = SupabaseClient<Database>;

export async function loadConnections(
  sb: Sb,
  organizationId: string,
): Promise<RetailerConnection[]> {
  const { data, error } = await sb
    .from('retailer_connections')
    .select('id, provider, retailer, status, last_verified_at')
    .eq('organization_id', organizationId)
    .order('retailer', { ascending: true });

  if (error) throw error;

  const rows: RetailerConnection[] = [];
  for (const r of data ?? []) {
    // The retailer column is free text at the DB layer; only surface rows whose
    // value maps to a retailer we can actually order from. Dropping one is
    // logged rather than silent: if a store leaves SUPPORTED_RETAILERS, its
    // connection would otherwise vanish from the UI while the row — and the
    // provider account handle it points at — stayed behind.
    if (!isOrderableRetailer(r.retailer)) {
      // error, not warn: the row still holds a live provider account handle, so
      // the org's store credentials are sitting at Zinc for a store the product
      // no longer acknowledges. Field names match the rest of lib/ordering so
      // `subsystem:web:ordering` and `organization_id:<uuid>` actually find it.
      logger.error('ordering: connection references an unsupported retailer', {
        subsystem: 'web:ordering',
        organization_id: organizationId,
        connection_id: r.id,
        retailer: r.retailer,
      });
      continue;
    }
    if (r.provider !== 'zinc') {
      // Unreachable while the DB check constraint holds, but the same invisible
      // data loss as above if it ever stops holding — don't leave a silent
      // `continue` under a comment explaining why silence was wrong.
      logger.error('ordering: connection references an unknown provider', {
        subsystem: 'web:ordering',
        organization_id: organizationId,
        connection_id: r.id,
        provider: r.provider,
      });
      continue;
    }
    rows.push({
      id: r.id,
      provider: r.provider,
      retailer: r.retailer,
      status: r.status as RetailerConnection['status'],
      lastVerifiedAt: r.last_verified_at,
    });
  }
  return rows;
}

export async function activeConnectionFor(
  sb: Sb,
  organizationId: string,
  retailer: RetailerKey,
): Promise<(RetailerConnection & { externalRef: string }) | null> {
  const all = await loadConnections(sb, organizationId);
  const connection = all.find((c) => c.retailer === retailer && c.status === 'active');
  if (!connection) return null;
  // This reader is server-only: external_ref is a retailer credential and is
  // deliberately absent from the UI loader and authenticated column grants.
  const { data, error } = await sb
    .from('retailer_connections')
    .select('external_ref')
    .eq('id', connection.id)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw error;
  if (
    !data?.external_ref ||
    !(await connectionHandleIsExclusive(sb, organizationId, connection.provider, data.external_ref))
  )
    return null;
  return { ...connection, externalRef: data.external_ref };
}

/** Fail closed for historical duplicate bindings whose rightful owner is unknown. */
export async function connectionHandleIsExclusive(
  sb: Sb,
  organizationId: string,
  provider: ProviderKey,
  externalRef: string,
): Promise<boolean> {
  const { data, error } = await sb
    .from('retailer_connections')
    .select('id')
    .eq('provider', provider)
    .eq('external_ref', externalRef)
    .neq('organization_id', organizationId)
    .limit(1);
  if (error) throw error;
  return data?.length === 0;
}

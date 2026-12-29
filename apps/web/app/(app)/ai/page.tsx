import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { AiPageClient } from './ai-page-client';

export const dynamic = 'force-dynamic';

export default async function AiPage() {
  const session = await requireSession();
  const supabase = await createClient();

  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);

  const [{ count: skuCount }, { data: vendors }, { count: invoicesThisMonth }] = await Promise.all([
    // Same filter as the Inventory list — a soft-removed row is not a SKU.
    supabase
      .from('inventory_items')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', session.organizationId)
      .is('removed_at', null),
    supabase
      .from('invoices')
      .select('vendor_name')
      .eq('organization_id', session.organizationId)
      .not('vendor_name', 'is', null),
    supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', session.organizationId)
      .gte('created_at', monthStart.toISOString()),
  ]);

  const supplierCount = new Set((vendors ?? []).map((v) => v.vendor_name).filter(Boolean)).size;

  return (
    <AiPageClient
      stats={{
        skus: skuCount ?? 0,
        suppliers: supplierCount,
        invoicesThisMonth: invoicesThisMonth ?? 0,
      }}
    />
  );
}

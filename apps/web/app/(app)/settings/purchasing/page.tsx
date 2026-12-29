import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { loadConnections } from '@/lib/ordering/connections-load';
import { loadShipToOptions } from '@/lib/ordering/ship-to-load';
import { isZincTestMode, orderingEnabled } from '@/lib/ordering/config';
import {
  RetailerConnections,
  type ConnectionView,
} from '@/components/settings/retailer-connections';
import {
  BuildingAddresses,
  type BuildingAddressView,
} from '@/components/settings/building-addresses';
import { PosShadowReview } from '@/components/settings/pos-shadow-review';
import { loadPosShadowReview } from '@/lib/pos/shadow-load';
import { canAdminister } from '@/lib/auth/permissions';
import { logger } from '@/lib/logger';
import { AutomaticOrderPolicy } from '@/components/settings/automatic-order-policy';
import { CohortConsent } from '@/components/settings/cohort-consent';
import { GmailMailbox } from '@/components/settings/gmail-mailbox';
import { SquareConnection } from '@/components/settings/square-connection';
import { CloverConnection } from '@/components/settings/clover-connection';
import { StockAuthorityControls } from '@/components/settings/stock-authority';
import { loadCohortConsent } from '@/lib/buy/cohort-load';
import {
  loadAutomaticPolicy,
  loadAutomaticPolicyItems,
} from '@/lib/ordering/automatic-policy-load';

export const dynamic = 'force-dynamic';

export default async function PurchasingSettingsPage({
  searchParams,
}: {
  /** `reconnect=<store>`: Past orders' "Reconnect store" opens that store's sign-in. */
  searchParams: Promise<{ reconnect?: string; mailbox?: string; clover?: string; square?: string }>;
}) {
  const [session, { reconnect, mailbox, clover, square }] = await Promise.all([
    requireSession(),
    searchParams,
  ]);
  const supabase = await createClient();

  const enabled = orderingEnabled();
  const [connections, shipToRows, posReview, policySettings, cohortConsent] = await Promise.all([
    // Policy review uses saved account metadata even while dispatch is unconfigured.
    enabled || canAdminister(session.role)
      ? loadConnections(supabase, session.organizationId)
      : Promise.resolve([]),
    loadShipToOptions(supabase, session.organizationId),
    canAdminister(session.role)
      ? loadPosShadowReview(supabase, session.organizationId).catch(() => {
          logger.warn('POS observations unavailable', { organizationId: session.organizationId });
          return 'unavailable' as const;
        })
      : null,
    canAdminister(session.role)
      ? Promise.all([
          loadAutomaticPolicy(supabase, session.organizationId),
          loadAutomaticPolicyItems(supabase, session.organizationId),
        ])
          .then(([policy, items]) => ({ policy, items }))
          .catch(() => {
            logger.warn('Automatic policy unavailable', { organizationId: session.organizationId });
            return null;
          })
      : null,
    session.role === 'owner'
      ? loadCohortConsent(supabase, session.organizationId).catch(() => {
          logger.warn('Cohort consent unavailable', { organizationId: session.organizationId });
          return null;
        })
      : null,
  ]);
  const views: ConnectionView[] = connections.map((c) => ({
    id: c.id,
    retailer: c.retailer,
    status: c.status,
    lastVerifiedAt: c.lastVerifiedAt,
  }));
  const buildings: BuildingAddressView[] = shipToRows.map((o) => ({
    locationId: o.locationId,
    name: o.name,
    complete: o.complete,
    preview: o.shipTo ? `${o.shipTo.line1}, ${o.shipTo.city} ${o.shipTo.state}` : null,
    draft: o.draft,
  }));

  return (
    <div className="space-y-4">
      <PageHeader
        back={<BackLink href="/settings" label="Settings" />}
        title="Purchasing"
        subtitle="Connect the stores you buy from so your team can order low items straight from the Restock board — placed on your own store account, no re-typing."
      />
      <RetailerConnections
        connections={views}
        enabled={enabled}
        testMode={enabled && isZincTestMode()}
        reconnect={reconnect ?? null}
      />
      <BuildingAddresses buildings={buildings} />
      {canAdminister(session.role) && <GmailMailbox result={mailbox} />}
      {canAdminister(session.role) && <CloverConnection result={clover} />}
      {canAdminister(session.role) && <SquareConnection result={square} />}
      {canAdminister(session.role) && <StockAuthorityControls />}
      {canAdminister(session.role) && (
        <AutomaticOrderPolicy
          initial={policySettings?.policy ?? null}
          items={policySettings?.items ?? []}
          unavailable={!policySettings}
          connections={views}
          buildings={buildings}
        />
      )}
      <PosShadowReview
        review={posReview === 'unavailable' ? null : posReview}
        unavailable={posReview === 'unavailable'}
      />
      {session.role === 'owner' && <CohortConsent initial={cohortConsent} />}
    </div>
  );
}

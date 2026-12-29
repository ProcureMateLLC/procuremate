import './design.css';
import './design-extras.css';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { REQUEST_ID_HEADER } from '@/lib/observability/request-id';
import { RequestIdProvider } from '@/components/observability/request-id-provider';
import { createClient } from '@/lib/supabase/server';
import { isWorkspaceLocked } from '@/lib/billing/check';
import { getEnv } from '@/lib/env';
import { loadReorderBoard } from '@/lib/buy/reorder-board-load';
import { summarizeReorderBoard } from '@/lib/buy/reorder-board';
import { loadTourCompleted } from '@/lib/tour/read';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { RestockAccessProvider } from '@/components/buy/restock-access';
import { AppShell } from '@/components/design/app-shell';
import { IdentifyUser } from '@/components/analytics/identify-user';
import { TrialBanner } from '@/components/billing/trial-banner';
import { AiCreditBanner } from '@/components/settings/ai-credit-banner';
import { resolveTrialBanner } from '@/lib/billing/trial-banner';
import { loadCreditState } from '@/lib/ai-credit/balance-load';
import { canAdminister } from '@/lib/auth/permissions';
import { AppTopstrip } from '@/components/design/app-topstrip';
import { initials } from '@/components/design/format';
import { loadViewerName } from '@/lib/auth/viewer-name';
import { nowMs } from '@/lib/dates';

/**
 * Authenticated app shell — matches v4 branded mockups (`screens-v4/_brand.css`).
 *
 * `.pm-shell` is a plain CSS grid (`232px minmax(0, 1fr)`) so layout is
 * unambiguous and immune to Tailwind class-ordering surprises. The sidebar is
 * a normal grid child (sticky positioned); below 900px it slides off-canvas
 * and a burger reveals it as a drawer.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await requireSession();

  // Handed to the client error boundary below so a crash can quote the same id
  // the response header carried and the server log lines are stamped with.
  // Middleware sets it on the forwarded request, so it is present here.
  const requestId = (await headers()).get(REQUEST_ID_HEADER);

  // Billing gate — redirect to /billing/locked when trial has ended or
  // subscription is past_due / canceled / locked. Gated behind
  // BILLING_ENFORCEMENT_ENABLED (default OFF) so an expired trial can't lock a
  // workspace out of prod until billing is deliberately turned on.
  const supabase = await createClient();
  const { data: orgBilling } = await supabase
    .from('organizations')
    .select('billing_status, trial_ends_at, has_payment_method, plan')
    .eq('id', session.organizationId)
    .maybeSingle();
  if (
    getEnv().BILLING_ENFORCEMENT_ENABLED === 'true' &&
    orgBilling &&
    isWorkspaceLocked(orgBilling)
  ) {
    redirect('/billing/locked');
  }

  // Informational free-trial banner (independent of enforcement): days remaining
  // while the org is on its first free month.
  const trialBanner = resolveTrialBanner(orgBilling, nowMs());

  // Restock availability for THIS session, published to the client: the sidebar
  // row gates on it, and /buy plus its API routes
  // re-check server-side via the same cached resolver, so no two surfaces can
  // disagree about who gets the board. Camera availability is not published:
  // nothing in the shell reads it on the client, so camera pages ask
  // cameraAccessForSession() themselves.
  // The Home badge is deliberately the only nav badge. It uses the shared
  // reorder summary (`buy + move`) so the rail, Home KPIs, Inventory and Restock
  // all answer "what needs attention?" from one engine output. AI credit no
  // longer consumes permanent sidebar space, but the shared credit read still
  // drives the one event that deserves app-wide interruption: 90% used.
  // The camera monitoring notice is deliberately NOT here (PM-641): it belongs to
  // the camera journey (camera setup and Camera settings), so a workspace without
  // cameras never meets it on its first dashboard visit.
  const [restockEnabled, reorderBoard, aiCredit, tourSeen, userName] = await Promise.all([
    restockAccessForSession(),
    loadReorderBoard(supabase, session.organizationId),
    loadCreditState(supabase, session.organizationId),
    loadTourCompleted(),
    // The profile name, as Activity shows it; Home's greeting reuses this read.
    loadViewerName(session.userId, session.organizationId, session.email),
  ]);
  const homeAttention = summarizeReorderBoard(reorderBoard, null).attention;

  return (
    <RestockAccessProvider enabled={restockEnabled}>
      <AppShell
        orgName={session.organizationName}
        userName={userName}
        userEmail={session.email}
        userInitials={initials(userName)}
        homeAttention={homeAttention}
        showPlanUpgrade={
          canAdminister(session.role) &&
          orgBilling?.plan === 'starter' &&
          orgBilling.billing_status === 'active'
        }
        tourSeen={tourSeen}
      >
        <IdentifyUser userId={session.userId} />
        {trialBanner && <TrialBanner daysLeft={trialBanner.daysLeft} ended={trialBanner.ended} />}
        <AiCreditBanner
          pctUsed={aiCredit.pctUsed}
          blocked={aiCredit.blocked}
          canManage={canAdminister(session.role)}
          purchasedRemainingMicros={aiCredit.purchasedRemainingMicros}
        />
        <AppTopstrip notificationScope={`${session.organizationId}:${session.userId}`} />
        {/* Wraps exactly the slot `app/(app)/error.tsx` renders into, so the
          boundary can read the id via useRequestId(). */}
        <RequestIdProvider value={requestId}>{children}</RequestIdProvider>
      </AppShell>
    </RestockAccessProvider>
  );
}

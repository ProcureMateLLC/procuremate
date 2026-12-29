import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { isBillingStatus } from '@/lib/billing/status';
import { formatBillingDate } from '@/lib/billing/format';
import { logger } from '@/lib/logger';
import { BillingSuccessConfirm } from '@/components/billing/billing-success-confirm';
import { nowMs } from '@/lib/dates';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Billing updated — ProcureMate',
};

/**
 * Post-checkout landing. The checkout is subscription-mode with the trial
 * aligned to the org's remaining trial, so in the common free-trial case NOTHING
 * is charged here — the card is only saved and the subscription is `trialing`
 * until the trial ends. We only ever charge (→ `active`) when the trial had
 * already lapsed. The copy must reflect which of those happened, or it tells a
 * trial user they "paid" when they didn't.
 *
 * Stripe appends `?session_id=cs_…` on return. It is handed to the client
 * confirm, which applies the session server-side (`/api/billing/confirm-checkout`)
 * before polling the lock — so unlocking never waits on the webhook.
 */
export default async function BillingSuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string | string[] }>;
}) {
  const session = await requireSession();
  const rawSessionId = (await searchParams).session_id;
  const checkoutSessionId =
    typeof rawSessionId === 'string' && rawSessionId.startsWith('cs_') ? rawSessionId : null;
  const supabase = await createClient();
  const { data: org, error: orgErr } = await supabase
    .from('organizations')
    .select('billing_status, trial_ends_at')
    .eq('id', session.organizationId)
    .maybeSingle();
  if (orgErr) {
    logger.warn('billing success: org read failed', {
      organizationId: session.organizationId,
      error: orgErr.message,
    });
  }

  // This renders BEFORE the session is applied (the client confirm below does
  // that), so `billing_status` is the PRE-checkout state. Only an org still
  // inside its trial had a trial-aligned (no-charge) checkout; a lapsed trial,
  // dunning, or cancelled org was charged now.
  const status = isBillingStatus(org?.billing_status) ? org.billing_status : 'trialing';
  const trialEndsAt = org?.trial_ends_at ? new Date(org.trial_ends_at) : null;
  const trialStillRunning = trialEndsAt !== null && trialEndsAt.getTime() > nowMs();
  const charged = !(status === 'trialing' && trialStillRunning);
  const firstCharge = formatBillingDate(org?.trial_ends_at ?? null);

  return (
    <main
      style={{
        minHeight: '100vh',
        background: '#00143F',
        color: 'white',
        padding: '56px 24px',
      }}
    >
      <div style={{ maxWidth: 560, margin: '0 auto' }}>
        <h1 style={{ fontSize: 28, marginBottom: 12, fontWeight: 700 }}>
          {charged ? 'Payment received.' : 'Card saved.'}
        </h1>
        <p style={{ fontSize: 16, lineHeight: 1.6, color: 'rgba(255,255,255,.8)' }}>
          {charged ? (
            'Your subscription is active and your workspace is unlocked. A receipt is on its way to your email.'
          ) : (
            <>
              Your card is on file — you won’t be charged today. Your free trial continues
              {firstCharge ? `, and your first charge is on ${firstCharge}` : ''}. We’ll email you
              before then, and your workspace stays unlocked the whole time.
            </>
          )}
        </p>
        <BillingSuccessConfirm charged={charged} checkoutSessionId={checkoutSessionId} />
      </div>
    </main>
  );
}

import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { AiUsageCard } from '@/components/settings/ai-usage-card';
import { AiCreditConfirm } from '@/components/settings/ai-credit-confirm';
import { Suspense } from 'react';
import { loadCreditState, loadSpendByKind } from '@/lib/ai-credit/balance-load';
import { utcMonthStartIso } from '@/lib/ai-credit/balance';
import { coerceTier } from '@/lib/ai-credit/tiers';

export default async function AiUsagePage() {
  const session = await requireSession();
  const supabase = await createClient();

  // Same loader the app-shell threshold banner, the API and the gate use.
  // Nothing on this page computes its own numbers, so the warning and the
  // detailed balance cannot disagree.
  const [credit, byKind, { data: org }] = await Promise.all([
    loadCreditState(supabase, session.organizationId),
    loadSpendByKind(supabase, session.organizationId),
    supabase
      .from('organizations')
      .select('ai_model_tier')
      .eq('id', session.organizationId)
      .single(),
  ]);

  return (
    <div className="space-y-4">
      <PageHeader
        back={<BackLink href="/settings" label="Settings" />}
        title="AI credit"
        subtitle="Everything that uses AI draws from the same credit — the Argus assistant, invoice scanning, camera and photo counts, and price research. When it runs out, AI pauses until the next month or until you add credit."
      />
      {/* useSearchParams needs a Suspense boundary in an RSC tree. */}
      <Suspense fallback={null}>
        <AiCreditConfirm />
      </Suspense>
      <AiUsageCard
        includedMicros={credit.includedMicros}
        includedUsedMicros={credit.includedUsedMicros}
        includedRemainingMicros={credit.includedRemainingMicros}
        purchasedRemainingMicros={credit.purchasedRemainingMicros}
        pctUsed={credit.pctUsed}
        blocked={credit.blocked}
        tier={coerceTier(org?.ai_model_tier)}
        byKind={byKind}
        canEdit={canAdminister(session.role)}
        periodStart={utcMonthStartIso()}
      />
    </div>
  );
}

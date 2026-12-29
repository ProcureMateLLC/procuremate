'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { formatArgusTokens } from '@procuremate/shared-types';
import { CREDIT_PACKS_MICROS } from '@/lib/ai-credit/packs';
import { AI_MODEL_TIERS, TIER_COPY, type AiModelTier } from '@/lib/ai-credit/tiers';

export interface KindSpendView {
  kind: string;
  costMicros: number;
  calls: number;
}

/** Plain-language names for the spend breakdown. Users don't think in
 *  subsystems, so "Invoice scanning" beats "invoice". */
const KIND_LABEL: Record<string, string> = {
  chat: 'Argus assistant',
  invoice: 'Invoice scanning',
  vision: 'Camera & photo counts',
  research: 'Price & vendor research',
  onboarding: 'Setup assistant',
  other: 'Other',
};

export function AiUsageCard({
  includedMicros,
  includedUsedMicros,
  includedRemainingMicros,
  purchasedRemainingMicros,
  pctUsed,
  blocked,
  tier,
  byKind,
  canEdit,
  periodStart,
}: {
  includedMicros: number;
  includedUsedMicros: number;
  includedRemainingMicros: number;
  purchasedRemainingMicros: number;
  pctUsed: number;
  blocked: boolean;
  tier: AiModelTier;
  byKind: KindSpendView[];
  canEdit: boolean;
  periodStart: string;
}) {
  const router = useRouter();
  const [savingTier, setSavingTier] = useState<AiModelTier | null>(null);
  const [buying, setBuying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nearLimit = !blocked && pctUsed >= 80;
  const resets = new Date(periodStart);
  resets.setUTCMonth(resets.getUTCMonth() + 1);
  const resetsLabel = resets.toLocaleDateString(undefined, {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });

  async function selectTier(next: AiModelTier) {
    if (next === tier) return;
    setSavingTier(next);
    setError(null);
    const res = await fetch('/api/ai-usage', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ai_model_tier: next }),
    });
    setSavingTier(null);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      setError(body?.error?.message ?? 'Could not change the model');
      return;
    }
    router.refresh();
  }

  async function buyCredit(amountMicros: number) {
    setBuying(true);
    setError(null);
    const res = await fetch('/api/ai-credit/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount_micros: amountMicros }),
    });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      data?: { url?: string };
      error?: { message?: string };
    } | null;
    if (!res.ok || !body?.data?.url) {
      setBuying(false);
      setError(body?.error?.message ?? 'Could not start checkout');
      return;
    }
    // assign(), not `.href =`: same navigation, but the compiler's
    // immutability rule rejects writing a global's property from a compiled fn.
    window.location.assign(body.data.url);
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>This month</CardTitle>
          {/* Never presented as a charge: the allowance is bundled into the
              base plan and the org is never billed $10 for it. */}
          <CardDescription>
            {formatArgusTokens(includedMicros)} Argus tokens are included with your plan every
            month. Resets {resetsLabel}.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <div className="flex items-baseline justify-between">
              <span className="text-h2 font-black tabular-nums text-navy">
                {formatArgusTokens(includedUsedMicros)}
              </span>
              <span className="text-body-sm text-navy-60">
                of {formatArgusTokens(includedMicros)} Argus tokens ({pctUsed}%)
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={
                  blocked ? 'h-full bg-danger' : nearLimit ? 'h-full bg-warning' : 'h-full bg-aqua'
                }
                style={{ width: `${pctUsed}%` }}
              />
            </div>

            {purchasedRemainingMicros > 0 && (
              <p className="mt-2 text-body-sm text-navy-60">
                Plus {formatArgusTokens(purchasedRemainingMicros)} purchased Argus tokens, which
                don’t expire and are used only after the included amount runs out.
              </p>
            )}

            {/* The old copy here claimed "new motion events are being dropped",
                which was false — nothing enforced the cap. It is true now. */}
            {blocked && (
              <p className="mt-2 text-body-sm text-danger">
                AI is paused — your credit for this month is used up. It resets {resetsLabel}, or
                add credit below to keep going now.
              </p>
            )}
            {nearLimit && (
              <p className="mt-2 text-body-sm text-warning">
                {formatArgusTokens(includedRemainingMicros)} Argus tokens left this month.
              </p>
            )}
          </div>

          {byKind.length > 0 && (
            <div className="space-y-2 border-t pt-4">
              <p className="text-tiny font-medium uppercase tracking-wider text-navy-50">
                Where it went
              </p>
              {byKind.map((k) => (
                <div key={k.kind} className="flex items-baseline justify-between text-body-sm">
                  <span className="text-navy">{KIND_LABEL[k.kind] ?? k.kind}</span>
                  <span className="tabular-nums text-navy-60">
                    {formatArgusTokens(k.costMicros)} Argus tokens
                    <span className="ml-2 text-navy-50">
                      {k.calls.toLocaleString()} {k.calls === 1 ? 'request' : 'requests'}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {canEdit && (
        <Card>
          <CardHeader>
            <CardTitle>Add credit</CardTitle>
            <CardDescription>
              Credit you buy never expires and is used only after each month’s included amount.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {/* Amounts come from the server allowlist (CREDIT_PACKS_MICROS), not a
                hardcoded list, so the UI can never offer a pack the checkout route
                would 422 — or omit one the server accepts. */}
            {CREDIT_PACKS_MICROS.map((micros) => (
              <Button
                key={micros}
                variant="secondary"
                disabled={buying}
                onClick={() => void buyCredit(micros)}
              >
                {buying
                  ? 'Starting…'
                  : `${formatArgusTokens(micros)} tokens — $${micros / 1_000_000}`}
              </Button>
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Which AI to use</CardTitle>
          <CardDescription>
            A stronger model gives better answers on hard questions and uses your credit faster.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {AI_MODEL_TIERS.map((t) => {
            const selected = t === tier;
            return (
              <button
                key={t}
                type="button"
                disabled={!canEdit || savingTier !== null}
                onClick={() => void selectTier(t)}
                aria-pressed={selected}
                className={`w-full rounded-lg border p-3 text-left transition ${
                  selected ? 'border-aqua bg-aqua/5' : 'hover:border-navy-30 border-muted'
                } ${!canEdit ? 'cursor-default opacity-70' : ''}`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-navy">{TIER_COPY[t].label}</span>
                  {savingTier === t ? (
                    <span className="text-body-sm text-navy-60">Saving…</span>
                  ) : (
                    selected && <span className="text-body-sm text-aqua">Selected</span>
                  )}
                </div>
                <p className="mt-1 text-body-sm text-navy-60">{TIER_COPY[t].description}</p>
              </button>
            );
          })}
          {!canEdit && (
            <p className="text-tiny font-medium uppercase tracking-wider text-navy-50">
              Only an admin can change this.
            </p>
          )}
        </CardContent>
      </Card>

      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

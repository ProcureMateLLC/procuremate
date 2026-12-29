import { RESTOCK_READY } from '@/lib/buy/restock-availability';
import Link from 'next/link';
import { Check } from 'lucide-react';
import { ALL_VERTICALS, formatArgusTokens, getVerticalConfig } from '@procuremate/shared-types';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { SiteHeader } from '@/components/marketing/site-header';
import { SiteFooter } from '@/components/marketing/site-footer';
import { Eyebrow } from '@/components/marketing/eyebrow';
import { FadeIn } from '@/components/marketing/fade-in';
import { TexturePanel } from '@/components/marketing/texture-panel';
import {
  BILLING_PLANS,
  CAMERA_AI_CREDIT_MICROS,
  CAMERA_MONTHLY_USD,
  PLAN_IDS,
  formatUsd,
  includedAiMicros,
} from '@/lib/billing/pricing';
import { CAMERA_CLIP_ANALYSIS_DETAIL } from '@/lib/camera/camera-privacy-copy';

export const metadata = {
  title: 'Pricing — ProcureMate',
  description: `Starter ${formatUsd(BILLING_PLANS.starter.monthlyUsd)}/month or Pro ${formatUsd(BILLING_PLANS.pro.monthlyUsd)}/month with one camera. Unlimited buildings, rooms, and users. Extra Pro cameras ${formatUsd(CAMERA_MONTHLY_USD)}/month each.`,
};

const INCLUDED = [
  'Unlimited buildings, rooms, and users',
  'Inventory tracking and manual counts',
  'Dashboard and mobile access',
  'Reorder alerts and invoice scanning',
  '60-day money-back guarantee; supplied hardware must be returned',
];
const FAQ: { q: string; a: string }[] = [
  {
    q: 'How does the camera tracking work?',
    a: `Choose one shelf area for each network camera. ${CAMERA_CLIP_ANALYSIS_DETAIL} The resulting shelf-change result stays behind the confidence and review gates before it can change inventory. No barcodes or scan rounds.`,
  },
  {
    q: "What if I don't have a camera?",
    a: 'Starter works without a camera. Choose Pro for automatic monitoring: one camera and installation are included.',
  },
  {
    q: 'Is my data private?',
    a: `Continuous network-camera video is not sent to ProcureMate’s cloud, and camera credentials stay in the facility computer’s operating-system keychain. Authorized setup previews can be viewed on a phone over the facility network. ${CAMERA_CLIP_ANALYSIS_DETAIL} Clips use authenticated HTTPS. Manual shelf-photo scans are separate: still images you choose to submit may be sent to cloud vision providers. There is no facial recognition, and strict tenant isolation keeps one organization's data separate from another's.`,
  },
  {
    q: 'How many cameras do I need?',
    a: `Pro includes one camera for ${formatUsd(BILLING_PLANS.pro.monthlyUsd)}/month. Each additional camera costs ${formatUsd(CAMERA_MONTHLY_USD)}/month. Each camera watches the inventory area you select; the number of buildings does not change your plan price.`,
  },
  {
    q: 'Do you offer nonprofit discounts?',
    a: 'Yes. Shelters, food banks, and small clinics get special consideration — reach out about nonprofit and foundation-funded deployments and we will work something out.',
  },
  {
    q: 'Can I add or remove cameras later?',
    a: `Yes. Choose your Pro camera allowance in Settings → Billing. The included camera is part of the ${formatUsd(BILLING_PLANS.pro.monthlyUsd)}/month plan; each additional camera is ${formatUsd(CAMERA_MONTHLY_USD)}/month. You see the total before confirming. Plan changes start billing at your next renewal, with no immediate charge or proration.`,
  },
  {
    q: 'What happens after the 30-day free trial?',
    a: 'You add a card before the trial ends to keep your access — we email you a few days ahead so nothing surprises you. No card on file means access simply pauses; your data is kept safe.',
  },
  {
    q: 'Do you support multiple locations?',
    a: 'Yes. Both Starter and Pro include unlimited buildings, rooms, and users. Creating or deleting buildings never changes your subscription price.',
  },
];

export default function PricingPage() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteHeader />

      {/* Hero */}
      <section className="relative overflow-hidden bg-gradient-to-b from-aqua-tint via-white to-white">
        <div className="container py-20 md:py-28">
          <FadeIn>
            <div className="mx-auto max-w-3xl text-center">
              <Eyebrow>Pricing</Eyebrow>
              <h1 className="mt-4 text-h1 font-black tracking-tight text-navy md:text-display">
                Simple pricing. <span className="text-green">No surprises.</span>
              </h1>
              <p className="mx-auto mt-6 max-w-2xl text-body-lg text-navy-70">
                Starter {formatUsd(BILLING_PLANS.starter.monthlyUsd)}/month or Pro{' '}
                {formatUsd(BILLING_PLANS.pro.monthlyUsd)}/month with one camera included. Unlimited
                buildings, rooms, and users on both plans. First month free — no credit card
                required.
              </p>
            </div>
          </FadeIn>
        </div>
      </section>

      {/* Organization plans */}
      <section className="bg-white">
        <div className="container -mt-8 pb-16 md:-mt-12">
          <FadeIn>
            <div className="mx-auto grid max-w-4xl items-stretch gap-6 md:grid-cols-2">
              {PLAN_IDS.map((id) => {
                const plan = BILLING_PLANS[id];
                const isPro = id === 'pro';
                return (
                  <div
                    key={id}
                    className="flex h-full flex-col rounded-2xl border border-navy/15 bg-white p-8 text-navy shadow-md sm:p-10"
                  >
                    <Eyebrow>{plan.name}</Eyebrow>
                    <p className="mt-4 flex items-baseline gap-2">
                      <span className="text-display font-black tracking-tight">
                        {formatUsd(plan.monthlyUsd)}
                      </span>
                      <span className="text-body text-navy-70">/ month</span>
                    </p>
                    <p className="mt-3 text-body-sm text-navy-70">
                      {isPro
                        ? 'Automatic inventory monitoring with one camera and installation included.'
                        : 'Inventory, reorder alerts, and invoice scanning for your whole organization.'}
                    </p>
                    <ul className="mt-7 space-y-3 text-body-sm">
                      {INCLUDED.map((item) => (
                        <li key={item} className="flex items-start gap-2.5">
                          <Check
                            className="mt-0.5 h-4 w-4 shrink-0 text-green"
                            aria-hidden="true"
                          />
                          <span>{item}</span>
                        </li>
                      ))}
                      <li>
                        {formatArgusTokens(includedAiMicros(id))} Argus tokens each month
                        {isPro &&
                          `, including your Pro camera, plus ${formatArgusTokens(CAMERA_AI_CREDIT_MICROS)} for each paid extra camera slot`}
                      </li>
                      <li>
                        During your trial:{' '}
                        {formatArgusTokens(plan.aiIncludedMicros + CAMERA_AI_CREDIT_MICROS)} Argus
                        tokens, including one camera slot. No card required.
                      </li>
                      {isPro && <li>Extra camera credit starts when its invoice is paid.</li>}
                      <li>Full Marketplace / Restock access, vendor research, and savings tools</li>
                      {!RESTOCK_READY && <li>Live purchasing is currently in preview</li>}
                      {isPro && <li>Purchasing reports</li>}
                      {isPro && (
                        <li className="flex items-start gap-2.5">
                          <Check
                            className="mt-0.5 h-4 w-4 shrink-0 text-green"
                            aria-hidden="true"
                          />
                          <span>Additional cameras {formatUsd(CAMERA_MONTHLY_USD)}/month each</span>
                        </li>
                      )}
                    </ul>
                    <div className="mt-auto">
                      <Button asChild size="lg" className="mt-8 w-full">
                        {/* Auth redirects must receive this plan, not reuse a prefetched /signup redirect. */}
                        <a href={`/signup?plan=${id}`}>Start free trial →</a>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </FadeIn>
        </div>
      </section>

      {/* Tuned to your business — verticals as value, not a pricing axis */}
      <section className="bg-aqua-tint">
        <div className="container py-20">
          <FadeIn>
            <div className="mb-10 text-center">
              <Eyebrow>Built for your room</Eyebrow>
              <h2 className="mt-4 text-h2 font-black tracking-tight text-navy">
                Same camera, tuned to your <span className="text-green">business.</span>
              </h2>
              <p className="mx-auto mt-3 max-w-2xl text-body text-navy-70">
                The price doesn’t change by industry — the same plan powers every vertical. What
                changes is the item categories ProcureMate reads with and the camera notice you post
                — calibrated to how your room actually runs.
              </p>
            </div>
          </FadeIn>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {ALL_VERTICALS.map((v) => {
              const cfg = getVerticalConfig(v);
              return (
                <FadeIn key={v}>
                  <Card className="flex h-full flex-col rounded-xl p-6 transition-all hover:border-aqua hover:shadow-md">
                    {/* Use the Eyebrow component (navy on white) — raw text-aqua
                        on white is ~1.35:1 contrast, the exact issue Eyebrow exists
                        to avoid. */}
                    <Eyebrow>{cfg.displayName}</Eyebrow>
                    <p className="mt-3 flex-1 text-body-sm text-navy-70">{cfg.promptDescription}</p>
                  </Card>
                </FadeIn>
              );
            })}
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section className="bg-white">
        <div className="container py-20">
          <FadeIn>
            <div className="mx-auto max-w-3xl text-center">
              <Eyebrow>FAQ</Eyebrow>
              <h2 className="mt-4 text-h2 font-black tracking-tight text-navy">
                Common <span className="text-green">questions.</span>
              </h2>
            </div>
          </FadeIn>
          <div className="mx-auto mt-12 max-w-3xl space-y-3">
            {FAQ.map((item) => (
              <FadeIn key={item.q}>
                <details className="group rounded-lg border border-border bg-white p-5 transition-all open:border-aqua open:shadow-sm">
                  <summary className="flex cursor-pointer items-center justify-between gap-3 text-h4 font-bold text-navy [&::-webkit-details-marker]:hidden">
                    {item.q}
                    <span
                      aria-hidden="true"
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-pill bg-aqua-soft text-navy transition-transform group-open:rotate-45"
                    >
                      +
                    </span>
                  </summary>
                  <p className="mt-3 text-body text-navy-70">{item.a}</p>
                </details>
              </FadeIn>
            ))}
          </div>
        </div>
      </section>

      {/* Final CTA */}
      <section className="relative overflow-hidden bg-navy text-white">
        <div aria-hidden="true" className="brand-pattern-navy absolute inset-0 opacity-25" />
        <TexturePanel
          texture="02"
          tone="aqua"
          className="absolute -right-24 -top-24 hidden h-[440px] w-[440px] opacity-20 md:block"
        />
        <div className="container relative py-24">
          <FadeIn>
            <div className="mx-auto max-w-2xl text-center">
              <h2 className="text-h1 font-black tracking-tight text-white md:text-[64px]">
                Try it for 30 days. <span className="text-aqua">No credit card.</span>
              </h2>
              <div className="mt-10 flex flex-wrap justify-center gap-3">
                <Button asChild size="lg" className="px-8">
                  <Link href="/signup">Start free trial →</Link>
                </Button>
                <Button
                  asChild
                  size="lg"
                  variant="outline"
                  className="border-white/30 bg-transparent text-white hover:bg-white/10 hover:text-white"
                >
                  <Link href="/security">Read the security overview</Link>
                </Button>
              </div>
            </div>
          </FadeIn>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}

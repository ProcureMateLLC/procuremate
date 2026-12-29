import Link from 'next/link';
import { SignupForm } from '@/components/auth/signup-form';
import { Logo } from '@/components/brand/logo';
import { BrandHomeLink } from '@/components/brand/brand-home-link';
import { I } from '@/components/design/icons';
import { BILLING_PLANS, isBillingPlan } from '@/lib/billing/pricing';

const HIGHLIGHTS = [
  'Unlimited buildings, rooms, and users',
  'Inventory tracking and reorder alerts',
  'Dashboard and mobile access for your team',
];

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string | string[] }>;
}) {
  const query = await searchParams;
  const plan = isBillingPlan(query.plan) ? query.plan : undefined;
  return (
    <div className="pm-auth-screen grid min-h-screen lg:grid-cols-[1fr_minmax(480px,560px)]">
      {/* Brand panel — visible only on lg+ per spec */}
      <aside className="pm-auth-promo brand-pattern-navy relative hidden flex-col justify-between p-12 lg:flex">
        <BrandHomeLink>
          <Logo tone="white" priority height={36} withAi />
        </BrandHomeLink>
        <div className="space-y-6">
          <h2 className="text-display font-black leading-[1.05] text-white">
            Setup in <span className="text-aqua">10 minutes.</span>
          </h2>
          <p className="max-w-md text-body-lg text-white/75">
            Add your buildings, rooms, and inventory. Start your 30-day inventory trial with no
            credit card required.
          </p>
          <ul className="space-y-3 pt-2">
            {HIGHLIGHTS.map((line) => (
              <li key={line} className="flex items-center gap-3 text-body text-white/85">
                <span
                  aria-hidden="true"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-aqua/15 text-aqua"
                >
                  {I.check}
                </span>
                {line}
              </li>
            ))}
          </ul>
        </div>
        <p className="text-body-sm text-white/50">
          © {new Date().getFullYear()} ProcureMate. All rights reserved.
        </p>
      </aside>

      {/* Form panel */}
      <main className="pm-auth-content flex flex-col justify-center bg-white px-6 py-12 sm:px-12">
        <div className="mx-auto w-full max-w-sm">
          <div className="pm-auth-logo mb-8 flex justify-center lg:hidden">
            <Logo priority height={34} withAi />
          </div>

          <div className="pm-auth-heading mb-8 text-center lg:text-left">
            <h1 className="text-h1 font-bold tracking-tight text-navy">Create your account</h1>
            <p className="mt-2 text-body text-navy-60">
              Start with a 30-day trial, including one camera. No credit card required.
            </p>
            {plan && (
              <p className="mt-3 text-body-sm text-navy-60">
                You selected {BILLING_PLANS[plan].name}. Review your plan and price after setup.
                Your trial includes one camera. After the trial, camera access follows your paid
                plan.
              </p>
            )}
          </div>

          <SignupForm plan={plan} />

          <p className="mt-8 text-center text-body-sm text-navy-60">
            Already have an account?{' '}
            <Link
              href={plan ? `/login?plan=${plan}` : '/login'}
              className="font-semibold text-navy underline-offset-4 hover:underline"
            >
              Sign in
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

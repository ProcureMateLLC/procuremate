import Link from 'next/link';
import { Suspense } from 'react';
import { LoginForm } from '@/components/auth/login-form';
import { Logo } from '@/components/brand/logo';
import { BrandHomeLink } from '@/components/brand/brand-home-link';
import { SpinnerBlock } from '@/components/ui/spinner';
import { isBillingPlan } from '@/lib/billing/pricing';
import { safeRedirectPath } from '@/lib/url/safe-redirect';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string | string[]; redirect?: string | string[] }>;
}) {
  const query = await searchParams;
  const target = new URL(
    safeRedirectPath(typeof query.redirect === 'string' ? query.redirect : undefined),
    'http://localhost',
  );
  const redirectPlan = target.pathname === '/onboarding' ? target.searchParams.get('plan') : null;
  const plan = isBillingPlan(query.plan)
    ? query.plan
    : isBillingPlan(redirectPlan)
      ? redirectPlan
      : undefined;
  return (
    <div className="pm-auth-screen grid min-h-screen lg:grid-cols-[1fr_minmax(480px,560px)]">
      {/* Brand panel — visible only on lg+ per spec */}
      <aside className="pm-auth-promo brand-pattern-navy relative hidden flex-col justify-between p-12 lg:flex">
        <BrandHomeLink>
          <Logo tone="white" priority height={36} withAi />
        </BrandHomeLink>
        <div className="space-y-5">
          <h2 className="text-display font-black leading-[1.05] text-white">
            No more guessing what&apos;s <span className="text-aqua">on the shelf.</span>
          </h2>
          <p className="max-w-md text-body-lg text-white/75">
            Turn confirmed shelf changes into reviewable inventory updates — without barcode scans,
            manual count rounds, or spreadsheets.
          </p>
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
            <h1 className="text-h1 font-bold tracking-tight text-navy">Welcome back</h1>
            <p className="mt-2 text-body text-navy-60">Sign in to pick up where you left off.</p>
          </div>

          <Suspense fallback={<SpinnerBlock label="Loading sign in" className="h-72" />}>
            <LoginForm />
          </Suspense>

          <p className="mt-8 text-center text-body-sm text-navy-60">
            New to ProcureMate?{' '}
            <Link
              href={plan ? `/signup?plan=${plan}` : '/signup'}
              className="font-semibold text-navy underline-offset-4 hover:underline"
            >
              Create an account
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

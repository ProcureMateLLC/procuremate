import { redirect } from 'next/navigation';
import { hasCurrentLegalConsent, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
import { getAuthUser } from '@/lib/auth/session';
import { legalConsentNext } from '@/lib/auth/legal-consent';
import { LegalConsentForm } from '@/components/auth/legal-consent-form';

export default async function LegalConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const next = legalConsentNext((await searchParams).next);
  const user = await getAuthUser();
  if (!user) redirect(`/login?redirect=${encodeURIComponent(next)}`);
  if (hasCurrentLegalConsent(user.user_metadata)) redirect(next);
  return (
    <main className="pm-auth-screen flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm space-y-6">
        <h1 className="text-h1 font-bold text-navy">Review our terms</h1>
        <p className="text-body text-navy-60">
          Please accept our Terms and Privacy Policy to continue. We save this to your account, so
          you only need to do it again when they change.
        </p>
        <LegalConsentForm version={LEGAL_CONSENT_VERSION} next={next} />
      </div>
    </main>
  );
}

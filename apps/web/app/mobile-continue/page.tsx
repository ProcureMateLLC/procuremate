import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import {
  mobileContinuePath,
  mobileWebTarget,
  mobileWebWorkspaceDecision,
  verifyMobileWebHandoff,
} from '@/lib/mobile/web-handoff';
import { MobileWorkspaceMismatch } from './mobile-workspace-mismatch';

export default async function MobileContinuePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  const assertion = verifyMobileWebHandoff(token);
  const target = assertion ? mobileWebTarget(assertion.destination, assertion.resourceId) : null;
  if (!token || !assertion || !target) {
    return (
      <main className="grid min-h-dvh place-items-center bg-white px-6 py-12">
        <section className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-sm">
          <h1 className="text-h2 font-bold text-navy">This mobile link is not valid</h1>
          <p className="mt-3 text-body text-navy-70">
            Return to ProcureMate and open the web workspace again.
          </p>
        </section>
      </main>
    );
  }

  const returnPath = mobileContinuePath(token);
  const session = await getSession();
  const decision = mobileWebWorkspaceDecision(session, assertion);
  if (decision === 'login') {
    redirect(`/login?redirect=${encodeURIComponent(returnPath)}`);
  }
  if (decision === 'mismatch' && session) {
    return (
      <MobileWorkspaceMismatch
        currentWorkspace={session.organizationName}
        returnPath={returnPath}
      />
    );
  }

  redirect(target);
}

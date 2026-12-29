import Link from 'next/link';

export default function AccountDeletionPage() {
  return (
    <main className="container max-w-3xl py-12">
      <h1 className="text-h1 font-bold text-navy">Delete your ProcureMate account</h1>
      <div className="prose prose-sm mt-8 max-w-none">
        <p>
          To request permanent deletion of your own account and associated personal data, open
          Settings in the ProcureMate mobile app and choose Delete my account. Confirm the request
          on that screen. During workspace setup, the same option appears below the setup steps.
        </p>
        <p>
          If the app is unavailable or you no longer have access to it, email{' '}
          <a href="mailto:support@procuremateai.com?subject=Delete%20my%20ProcureMate%20account">
            support@procuremateai.com
          </a>{' '}
          from the email address associated with your account and ask to delete your account. Do not
          send your password. We may need to verify that the account belongs to you.
        </p>
        <p>
          Deletion requests are reviewed before completion. Your teammates&apos; accounts are not
          deleted. Workspace ownership, shared operational records, subscription responsibilities,
          and any required retention are reviewed separately. We will explain any data that must be
          retained and confirm when deletion is complete.
        </p>
        <p>
          A pending request can be cancelled in the app before processing begins. If you submitted
          your request by email, reply to that conversation to cancel.
        </p>
        <p>
          Read our <Link href="/privacy">Privacy Policy</Link> for information about the data
          ProcureMate collects.
        </p>
      </div>
    </main>
  );
}

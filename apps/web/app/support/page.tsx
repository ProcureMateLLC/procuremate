import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Support',
  description: 'Get help with ProcureMate accounts, inventory, and the mobile app.',
};

export default function SupportPage() {
  return (
    <main className="container max-w-3xl py-12">
      <h1 className="text-h1 font-bold text-navy">ProcureMate support</h1>
      <div className="prose prose-sm mt-8 max-w-none">
        <p>
          Need help signing in, checking stock, or using the mobile app? Email{' '}
          <a href="mailto:support@procuremateai.com">support@procuremateai.com</a>.
        </p>
        <p>
          Tell us your organization name, what you were trying to do, and what happened. For a
          mobile app issue, include your phone model and app version if available. Please do not
          send passwords, camera credentials, or sensitive information about people in your
          facility.
        </p>
        <h2>Having trouble signing in?</h2>
        <p>
          You can <Link href="/forgot-password">reset your password</Link> or ask your organization
          administrator to check your access.
        </p>
        <h2>Account and privacy questions</h2>
        <p>
          Read our <Link href="/privacy">Privacy Policy</Link> or{' '}
          <Link href="/account-deletion">account deletion guidance</Link>. Contact support if you
          cannot access your account.
        </p>
        <p>
          <Link href="/">Return to ProcureMate</Link>
        </p>
      </div>
    </main>
  );
}

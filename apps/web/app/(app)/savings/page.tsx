import { redirect } from 'next/navigation';

// Savings is now a report inside the Reports hub. Keep the old route alive for
// bookmarks/links by redirecting into the savings detail view.
export default function SavingsRedirect() {
  redirect('/reports/savings');
}

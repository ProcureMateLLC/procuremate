import { redirect } from 'next/navigation';

// Orders history now lives as the "Past Orders" tab inside the Buy page, so the
// two halves of purchasing read as one flow. This standalone route redirects
// there to keep any existing /orders links working.
export default function OrdersPage() {
  redirect('/buy?tab=past-orders');
}

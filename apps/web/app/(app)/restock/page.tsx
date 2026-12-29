import { redirect } from 'next/navigation';

// /restock was an earlier-iteration page for the shopping/sourcing flow. The
// live version lives at /buy with an AI-driven price-finding agent; this
// component just forwards anything still pointing at /restock there.
export default function RestockPage() {
  redirect('/buy');
}

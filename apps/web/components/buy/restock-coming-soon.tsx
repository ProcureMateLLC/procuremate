import Link from 'next/link';
import { ShoppingCart } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

/**
 * What a session outside the restock preview allowlist sees instead of the
 * board.
 *
 * Carries a real next action rather than only naming one in prose: a gated user
 * still needs to know what's running low, and Inventory answers that today
 * without the buying half. Withholding the board must not leave them at a dead
 * end — that is the whole rule this product is built on.
 */
export function RestockComingSoon() {
  return (
    <EmptyState
      icon={<ShoppingCart className="h-6 w-6" />}
      title="Restock is coming soon"
      description="Price comparison and ordering aren't switched on for your workspace yet. In the meantime, Inventory shows everything that's low and which room to move it from."
      action={
        <Button asChild>
          <Link href="/inventory">View inventory</Link>
        </Button>
      }
    />
  );
}

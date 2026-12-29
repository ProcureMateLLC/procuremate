import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

export function ReportsUpgrade({ canManage }: { canManage: boolean }) {
  return (
    <EmptyState
      title="Purchasing reports are included with Pro"
      description={`See spend trends, supplier performance and realized savings with Pro. ${canManage ? 'Choose your plan in Billing.' : 'Ask a workspace manager about upgrading.'} Inventory usage remains included with Starter.`}
      action={
        <>
          {canManage ? (
            <Button asChild>
              <Link href="/settings?tab=billing">View Pro plan</Link>
            </Button>
          ) : null}
          <Button asChild variant="outline">
            <Link href="/reports/usage">View inventory usage</Link>
          </Button>
        </>
      }
    />
  );
}

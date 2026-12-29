import * as React from 'react';
import { cn } from '@/lib/utils/cn';

/*
 * Brand-pattern empty state.
 *
 *   <EmptyState
 *     title="No inventory yet"
 *     description="Add items one at a time, or import from a CSV."
 *     action={<Button asChild><Link href="/inventory/new">Add item</Link></Button>}
 *   />
 *
 * Renders a card with the subtle aqua "p" pattern background, a navy
 * heading, navy-60 description, and an optional action slot.
 */

export interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}

export function EmptyState({ title, description, icon, action, className }: EmptyStateProps) {
  return (
    <div
      className={cn(
        'brand-pattern-aqua brand-pattern-quiet flex flex-col items-center justify-center rounded-lg border border-border px-6 py-16 text-center',
        className,
      )}
    >
      {icon && (
        <div className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-lg border border-aqua bg-card text-card-foreground">
          {icon}
        </div>
      )}
      <h3 className="text-h3 font-bold text-foreground">{title}</h3>
      {description && (
        <p className="mt-2 max-w-md text-body-sm text-muted-foreground">{description}</p>
      )}
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}

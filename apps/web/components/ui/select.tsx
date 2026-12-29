import * as React from 'react';
import { cn } from '@/lib/utils/cn';

/** Native select styled to match the brand input. */
export const Select = React.forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement>
>(({ className, children, ...props }, ref) => (
  <select
    ref={ref}
    className={cn(
      'flex h-11 w-full rounded-md border border-[var(--pm-line)] bg-[var(--pm-elev)] px-4 py-2 text-body text-ink ring-offset-background transition-colors focus-visible:border-aqua focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-aqua/40 disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    {...props}
  >
    {children}
  </select>
));
Select.displayName = 'Select';

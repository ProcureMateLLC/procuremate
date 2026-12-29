import * as React from 'react';
import { cn } from '@/lib/utils/cn';

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, type, ...props }, ref) => (
  <input
    type={type}
    ref={ref}
    className={cn(
      'flex h-11 w-full rounded-md border border-[var(--pm-line)] bg-[var(--pm-elev)] px-4 py-2 text-body text-ink ring-offset-background transition-colors file:border-0 file:bg-transparent file:text-body-sm file:font-medium placeholder:text-ink-3 focus-visible:border-aqua focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-aqua/40 disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Input.displayName = 'Input';

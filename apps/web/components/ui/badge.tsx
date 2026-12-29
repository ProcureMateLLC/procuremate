import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils/cn';

/*
 * Pill badges per brand spec. Status variants use the brand-derived status
 * tokens (green for in-stock, amber for low, red for out, navy/aqua for info).
 */
const badgeVariants = cva(
  'inline-flex items-center rounded-full px-3 py-1 text-caption font-medium transition-colors',
  {
    variants: {
      variant: {
        default: 'bg-aqua text-navy',
        secondary: 'bg-aqua-soft text-navy',
        outline: 'border border-border bg-card text-card-foreground',
        success: 'bg-success-soft text-success',
        warning: 'bg-warning-soft text-warning',
        destructive: 'bg-danger-soft text-danger',
        info: 'bg-info-soft text-info',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

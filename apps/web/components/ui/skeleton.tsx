import { cn } from '@/lib/utils/cn';

interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Accessible loading label when the skeleton stands on its own. */
  label?: string;
}

/**
 * Shape-preserving loading placeholder backed by the shared ProcureMate shimmer.
 * Pass layout classes or a style width/height so the real content cannot shift.
 */
export function Skeleton({ className, label, ...props }: SkeletonProps) {
  return (
    <div
      className={cn('pm-skel-block', className)}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'status' : undefined}
      {...props}
    />
  );
}

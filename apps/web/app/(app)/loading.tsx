import { Skeleton } from '@/components/ui/skeleton';

/** Renders while any /(app) route's server component is loading. */
export default function Loading() {
  return (
    <div className="pm-route-skel">
      <Skeleton style={{ height: 32, width: 192 }} />
      <div className="grid gap-4 md:grid-cols-3 lg:grid-cols-4">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <Skeleton key={i} label={i === 0 ? 'Loading page' : undefined} style={{ height: 112 }} />
        ))}
      </div>
    </div>
  );
}

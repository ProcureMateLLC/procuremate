import { Skeleton } from '@/components/ui/skeleton';

export default function ItemDetailLoading() {
  return (
    <div className="pm-route-skel">
      <Skeleton style={{ height: 30, width: 130, marginBottom: 4 }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
        <Skeleton style={{ height: 64, width: 64, borderRadius: 16 }} />
        <div style={{ flex: 1 }}>
          <Skeleton style={{ height: 28, width: '50%', marginBottom: 8 }} />
          <Skeleton style={{ height: 14, width: '70%' }} />
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <Skeleton style={{ height: 40, width: 80 }} />
          <Skeleton style={{ height: 40, width: 140 }} />
        </div>
      </div>
      <div className="pm-grid-stock">
        <Skeleton style={{ height: 220 }} />
        <Skeleton style={{ height: 220 }} />
      </div>
      <div className="pm-grid-3col">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} style={{ height: 110 }} />
        ))}
      </div>
      <Skeleton label="Loading item details" style={{ height: 280 }} />
    </div>
  );
}

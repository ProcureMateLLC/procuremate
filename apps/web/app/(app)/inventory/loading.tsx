import { Skeleton } from '@/components/ui/skeleton';

export default function InventoryLoading() {
  return (
    <div className="pm-route-skel">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: 16,
          alignItems: 'flex-start',
        }}
      >
        <div style={{ flex: 1, maxWidth: 420 }}>
          <Skeleton style={{ height: 28, width: 120, marginBottom: 8 }} />
          <Skeleton style={{ height: 14, width: 220 }} />
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <Skeleton style={{ height: 40, width: 120 }} />
          <Skeleton style={{ height: 40, width: 120 }} />
        </div>
      </div>
      {/* Mirrors the real page: the view toggle and the attention line, then the
          stock. It used to draw a four-tile KPI row the page has not had since
          the rooms-first merge, so the skeleton promised a layout that never
          arrived. */}
      <div className="inv-view-bar">
        <Skeleton style={{ height: 34, width: 168, borderRadius: 999 }} />
        <Skeleton style={{ height: 34, width: 210, borderRadius: 999 }} />
      </div>
      <Skeleton label="Loading inventory" style={{ height: 420 }} />
    </div>
  );
}

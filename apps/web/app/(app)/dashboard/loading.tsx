/**
 * Instant skeleton shown while /dashboard's server data resolves.
 * The `.pm-route-skel::before` rule paints a top-of-page progress bar.
 */
export default function DashboardLoading() {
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
          <div className="pm-skel-block" style={{ height: 28, width: '60%', marginBottom: 8 }} />
          <div className="pm-skel-block" style={{ height: 14, width: '85%' }} />
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <div className="pm-skel-block" style={{ height: 40, width: 130 }} />
          <div className="pm-skel-block" style={{ height: 40, width: 110 }} />
        </div>
      </div>
      <div className="pm-skel-block" style={{ height: 196, borderRadius: 24 }} />
      <div className="pm-grid-2col">
        <div className="pm-skel-block" style={{ height: 260 }} />
        <div className="pm-skel-block" style={{ height: 260 }} />
      </div>
    </div>
  );
}

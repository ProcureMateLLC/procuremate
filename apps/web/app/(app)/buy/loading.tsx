export default function BuyLoading() {
  return (
    <div className="pm-route-skel" role="status" aria-label="Loading restock">
      <span className="sr-only">Loading your restock board…</span>
      <div className="pm-skel-block restock-skel-heading" />
      <div className="pm-skel-block restock-skel-toolbar" />
      <div className="restock-grid" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <div key={i} className="pm-skel-block restock-skel-card" />
        ))}
      </div>
    </div>
  );
}

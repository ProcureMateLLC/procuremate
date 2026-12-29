export function Story() {
  return (
    <section className="story">
      <div className="story-inner">
        <h2>
          Same inventory, <span className="serif">better price.</span>
        </h2>
        <div className="story-body">
          <div className="story-col">
            <h4>Where it goes wrong</h4>
            <p>
              Staff is busy. No one is tracking inventory in real time. Things run out, and by the
              time you notice, it&apos;s already costing you.
            </p>
          </div>
          <div className="story-col">
            <h4 className="aqua">What changes here</h4>
            <p>
              One camera watches one selected shelf area. Confirmed changes become reviewable
              proposed inventory updates. ProcureMate keeps counts, internal moves, buy decisions,
              and better vendor prices together.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

interface SnapItem {
  id: string;
  name: string;
  unit: string;
  count: number;
}

const items: SnapItem[] = [
  { id: '01', name: 'Bandages, fabric', unit: 'boxes', count: 24 },
  { id: '02', name: 'Hand soap, 16 oz pump', unit: 'bottles', count: 18 },
  { id: '03', name: 'Tomato soup, 14 oz can', unit: 'cans', count: 96 },
  { id: '04', name: 'Granola bars, family pk', unit: 'boxes', count: 72 },
  { id: '05', name: 'Paper towels, 12-roll', unit: 'packs', count: 12 },
  { id: '06', name: 'Diapers, size 4', unit: 'packs', count: 25 },
];

// Header total = sum of card counts so the math always matches.
const totalCount = items.reduce((sum, it) => sum + it.count, 0);

export function BentoCamera() {
  return (
    <div className="b-card big span-3 reveal">
      <div className="b-eye mono">— 01 / Sees</div>
      <h3>One camera watches one clear shelf area.</h3>
      <p>
        Install ProcureMate Desktop once, connect a camera, and draw a box around the shelf area it
        should watch. Continuous video stays on that computer; only short image clips of a detected
        shelf action go to ProcureMate’s cloud to identify the product. No scanners, no tags, no
        separate helper.
      </p>
      <div className="cam-snap">
        <div className="cam-snap-bar">
          <span className="cam-snap-live mono">
            <span className="cam-snap-dot" aria-hidden="true" />
            <span>LIVE</span>
            <span className="cam-snap-sep">·</span>
            <span>CAM 01</span>
          </span>
          <span className="cam-snap-count mono">
            <b>{totalCount}</b>
            <small>units on hand</small>
          </span>
        </div>
        <div className="cam-snap-grid">
          {items.map((it) => (
            <div key={it.id} className="cam-snap-card">
              <span className="cam-snap-card-bracket" aria-hidden="true" />
              <div className="cam-snap-card-id mono">{it.id}</div>
              <div className="cam-snap-card-name">{it.name}</div>
              <div className="cam-snap-card-count">
                {it.count}
                <small>{it.unit}</small>
              </div>
            </div>
          ))}
        </div>
        <div className="cam-snap-foot mono">
          <span>0 tags · 0 scanners · no manual scan round</span>
          <span className="cam-snap-meta">Cloud-assisted vision</span>
        </div>
      </div>
    </div>
  );
}

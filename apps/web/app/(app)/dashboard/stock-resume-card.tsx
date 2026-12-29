import Link from 'next/link';
import type { StockResume } from '@/lib/onboarding/stock-resume';

/** A camera can only name products a room lists, so an empty room limits it. */
export const CAMERA_WITHOUT_ITEMS_NOTE =
  "Camera connected — it can't track specific items here until you add them.";

/**
 * Home's "Rooms still to stock" list (PM-639): each room with no items yet and a
 * button that opens that room's add-from-photo panel. Rendered only for people who
 * can add items, so nobody meets a button that would refuse them.
 */
export function StockResumeCard({ resume }: { resume: StockResume }) {
  if (resume.rows.length === 0) return null;
  return (
    <section className="pm-home-resume" aria-labelledby="home-resume-title">
      <div className="pm-seclab is-eyebrow">
        <h2 id="home-resume-title">Rooms still to stock</h2>
        {resume.total > resume.rows.length ? (
          <Link className="pm-teal-link" href="/locations">
            See all in Locations →
          </Link>
        ) : null}
      </div>
      <ul className="pm-home-card pm-home-resume-list">
        {resume.rows.map((row) => (
          <li key={row.roomId} className="pm-home-row">
            <div className="pm-home-resume-room">
              <span className="pm-home-resume-name">{row.roomName}</span>
              {resume.showBuilding && row.buildingName ? (
                <span className="pm-home-resume-detail">{row.buildingName}</span>
              ) : null}
              {row.hasCamera ? (
                <span className="pm-home-resume-detail">{CAMERA_WITHOUT_ITEMS_NOTE}</span>
              ) : null}
            </div>
            <Link
              href={row.href}
              className="pm-btn is-sm"
              aria-label={`Add items to ${row.roomName}`}
            >
              Add items
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

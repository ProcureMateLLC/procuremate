// The room-QR guest pages live OUTSIDE the (app) route group, so they don't
// inherit the app-shell layout that imports the design system. Pull design.css
// in here so both this flow and the reused <AddItemSheet> (which is built on the
// `ai-*` / `pm-*` classes) render correctly for logged-out scanners.
import '../(app)/design.css';
import '../(app)/design-extras.css';

export default function RoomQrLayout({ children }: { children: React.ReactNode }) {
  return children;
}

/**
 * Root template — unlike layout.tsx, this remounts on every navigation, so
 * each route fades in for a smooth cross-page transition.
 *
 * Deliberately opacity-only (no slide/zoom): a transform on this wrapper would
 * become the containing block for the marketing site's `position: sticky` nav
 * and `position: fixed` mobile menu and break them. Fading just opacity keeps
 * those intact. Honors prefers-reduced-motion.
 */
export default function Template({ children }: { children: React.ReactNode }) {
  return (
    <div className="duration-500 animate-in fade-in motion-reduce:animate-none">{children}</div>
  );
}

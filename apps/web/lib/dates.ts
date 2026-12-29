/**
 * The clock seam for Server Component pages (PM-463).
 *
 * The React Compiler purity rules forbid `Date.now()` / zero-arg `new Date()`
 * inside a component body — a render must be replayable. Server pages render
 * once per request, but the rule cannot know that, and hoisting the clock read
 * behind a named import is better anyway: the page's decisions become pure
 * functions of loaded data plus a stated "now".
 *
 * Client components must NOT call these from render — anchor time in state
 * (`useState(() => Date.now())`) or take it as a prop instead, so re-renders
 * cannot drift the value.
 */

/** The one sanctioned render-adjacent clock read for server pages. */
export function nowMs(): number {
  return Date.now();
}

/** ISO timestamp `days` days ago — the shape Supabase range filters take. */
export function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

import { describe, expect, it } from 'vitest';
import { TOUR_SEEN_KEY, TOUR_STEPS } from '../steps';

describe('TOUR_STEPS', () => {
  it('is exactly three hints, each anchored to something real on Home', () => {
    expect(TOUR_STEPS.map((s) => s.id)).toEqual(['home-cameras', 'nav-inventory', 'mate-bar']);
    for (const step of TOUR_STEPS) {
      expect(step.anchor).toMatch(/^\[data-tour="[a-z-]+"\]$/);
    }
  });

  it('points the first hint at the Home camera section, not a centered welcome card', () => {
    expect(TOUR_STEPS[0]?.anchor).toBe('[data-tour="home-cameras"]');
  });

  it('finishes with a "Done" call-to-action', () => {
    // Where to replay the hints is on every card (tour-overlay), not in one hint
    // a person may never reach.
    expect(TOUR_STEPS[TOUR_STEPS.length - 1]?.cta).toBe('Done');
  });

  it('never teaches deferred shopping or an old name', () => {
    const copy = TOUR_STEPS.map((s) => `${s.title} ${s.body}`).join(' ');
    expect(copy).not.toMatch(/\bMate\b|purchase|saving|restock/i);
    expect(copy).toContain('Argus');
  });

  it('keeps the camera hint true with no cameras, a paused plan, live cameras or a browser', () => {
    const body = TOUR_STEPS[0]?.body ?? '';
    // No promise of setup. And no reading of a tile's "Live" pill as monitoring: it
    // means a live picture on this computer, and a browser shows "Not live here" for
    // a camera that is watching.
    expect(body).not.toMatch(/set up|connect|\bLive\b|not live/i);
    // Points at the section's own Settings link for what each camera is doing.
    expect(body).toMatch(/Settings/);
  });

  it('uses only valid placements and accents', () => {
    const placements = new Set(['auto', 'top', 'bottom', 'left', 'right']);
    const accents = new Set(['aqua', 'violet']);
    for (const step of TOUR_STEPS) {
      expect(placements.has(step.placement)).toBe(true);
      if (step.accent) expect(accents.has(step.accent)).toBe(true);
    }
  });

  it('versions the seen-flag key', () => {
    expect(TOUR_SEEN_KEY).toMatch(/^pm-tour-v\d+$/);
  });

  it('every anchor exists as a data-tour attribute in the app source', async () => {
    // The regression this guards: the dashboard was redesigned and the old
    // issue cards were deleted, so "facility-issues" and "room-issues" resolved
    // to null and floated an unanchored card saying "…it shows up here".
    const { readFileSync, readdirSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');

    const roots = ['app', 'components'];
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === '__tests__') continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (full.endsWith('.tsx')) {
          const src = readFileSync(full, 'utf8');
          // Literal attributes, plus the values threaded through a `dataTour`
          // prop (the sidebar renders data-tour={item.dataTour}).
          for (const m of src.matchAll(/data-tour="([a-z-]+)"/g)) found.add(m[1]!);
          for (const m of src.matchAll(/dataTour:\s*'([a-z-]+)'/g)) found.add(m[1]!);
          for (const m of src.matchAll(/dataTour="([a-z-]+)"/g)) found.add(m[1]!);
        }
      }
    };
    for (const r of roots) walk(r);

    const missing = TOUR_STEPS.map((s) => s.anchor.replace(/^\[data-tour="|"\]$/g, '')).filter(
      (name) => !found.has(name),
    );
    expect(missing).toEqual([]);
    // Hooks nothing points at any more are gone, so they cannot be mistaken for anchors.
    for (const stale of ['facility-issues', 'room-issues', 'nav-restock']) {
      expect(found.has(stale)).toBe(false);
    }
  });
});

/**
 * First-run hints (PM-642): three short, non-blocking hints on Home, each pointing
 * at something real — the camera status section, Inventory in the menu, and the
 * Ask Argus bar. Every anchor is a `[data-tour="…"]` selector on an element that
 * renders on `/dashboard`, so the hints never navigate mid-flight. Replay opens
 * Home first (see TourProvider), and every card says where to replay them, since
 * following a hint away from Home ends them. An anchor that is missing or off screen
 * (Inventory inside the closed phone menu) falls back to a centered card, so the
 * wording has to make sense without the highlight too.
 */

import type { TourPreferred } from './placement';

/** Accent tint for the popup, matching the design-system pill vocabulary. */
type TourAccent = 'aqua' | 'violet';

export interface TourStep {
  /** Stable id (analytics + React keys). */
  id: string;
  /** `[data-tour="…"]` selector for the highlighted element. */
  anchor: string;
  title: string;
  body: string;
  /** Preferred popup side relative to the anchor. */
  placement: TourPreferred;
  /** Optional accent — `violet` is the internal-move colour (see design.css). */
  accent?: TourAccent;
  /** Optional pill shown above the title (e.g. "Internal move"). */
  badge?: string;
  /** Override for the advance button label (default "Next"). */
  cta?: string;
}

/**
 * localStorage key holding the "seen" flag. The account stamp (lib/tour/completion)
 * decides whether someone is shown the hints; this only bridges the moment before
 * the next server render. Bump the version suffix only to re-show everyone.
 */
export const TOUR_SEEN_KEY = 'pm-tour-v3';

/** Hints about things a new workspace can use today, never empty stock or shopping. */
export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: 'home-cameras',
    anchor: '[data-tour="home-cameras"]',
    title: 'Your cameras show here',
    // True with no cameras, a paused plan or live cameras, and in a browser: a
    // tile's "Live" means a live picture on this computer, not monitoring, so the
    // hint sends people to the section's Settings link for what each camera is doing.
    body: 'Open Settings to see whether each one is watching, paused or needs attention.',
    placement: 'bottom',
  },
  {
    id: 'nav-inventory',
    anchor: '[data-tour="nav-inventory"]',
    title: 'Review your inventory',
    body: 'Open Inventory (in the menu on a phone) to add products, confirm opening counts and review proposed changes. Targets can wait.',
    placement: 'right',
  },
  {
    id: 'mate-bar',
    anchor: '[data-tour="mate-bar"]',
    title: 'Ask Argus',
    body: 'Ask Argus anything about your workspace.',
    placement: 'bottom',
    cta: 'Done',
  },
];

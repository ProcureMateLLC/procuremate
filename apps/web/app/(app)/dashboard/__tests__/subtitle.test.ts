import { describe, it, expect } from 'vitest';
import { dashboardSubtitle } from '../subtitle';

describe('dashboardSubtitle', () => {
  it('does not infer stocked rooms from an empty action list', () => {
    expect(dashboardSubtitle({ trackedItems: 42, attention: 0, rooms: 3 })).toMatch(
      /review counts and targets/i,
    );
  });

  it('does not claim an untracked org is stocked', () => {
    const subtitle = dashboardSubtitle({ trackedItems: 0, attention: 0, rooms: 3 });
    expect(subtitle).not.toMatch(/stocked/i);
    expect(subtitle).toMatch(/add/i);
  });

  it('counts what needs attention when there is any', () => {
    expect(dashboardSubtitle({ trackedItems: 42, attention: 2, rooms: 3 })).toMatch(
      /2 items need attention/i,
    );
  });

  it('uses the singular for one item', () => {
    expect(dashboardSubtitle({ trackedItems: 42, attention: 1, rooms: 1 })).toMatch(
      /1 item needs attention across 1 room/i,
    );
  });

  it('does not claim an empty org when the count is unknown', () => {
    // A failed count coerces trackedItems to 0, but that must never be read
    // as "nothing tracked" — telling a real facility it has no inventory is
    // the unsafe direction of this error.
    const subtitle = dashboardSubtitle({
      trackedItems: 0,
      trackedItemsKnown: false,
      attention: 0,
      rooms: 3,
    });
    expect(subtitle).not.toMatch(/add your first/i);
    expect(subtitle).toMatch(/review counts and targets/i);
  });
});

describe('dashboardSubtitle with items that have no target', () => {
  it('names the next step instead of an all-clear when nothing is flagged', () => {
    expect(
      dashboardSubtitle({
        trackedItems: 9,
        attention: 0,
        rooms: 2,
        untargetedItems: 4,
        canSetTargets: true,
      }),
    ).toBe('4 items have no target —');
    expect(
      dashboardSubtitle({
        trackedItems: 9,
        attention: 0,
        rooms: 2,
        untargetedItems: 1,
        canSetTargets: true,
      }),
    ).toBe('1 item has no target —');
  });

  it('points staff at the item page, where they can set a target themselves', () => {
    const line = dashboardSubtitle({ trackedItems: 9, attention: 0, rooms: 2, untargetedItems: 4 });
    expect(line).toMatch(/^4 items have no target — set one on the item’s page/);
    expect(line).not.toMatch(/ask an owner or manager/);
  });

  it('keeps what needs attention first', () => {
    expect(
      dashboardSubtitle({
        trackedItems: 9,
        attention: 2,
        rooms: 1,
        untargetedItems: 4,
        canSetTargets: true,
      }),
    ).toMatch(/2 items need attention/);
  });
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RoomActivityEntry } from '@/lib/locations/activity-load';
import { RoomActivityFeed } from '../room-activity-feed';

const entry: RoomActivityEntry = {
  id: 'c1',
  at: '2026-10-22T20:31:00.000Z',
  delta: -1,
  source: 'camera',
  actorName: null,
  itemName: 'Soap',
  note: null,
};

describe('RoomActivityFeed automatic camera changes (PM-497)', () => {
  it('says the camera updated the count, naming it once', () => {
    const { container } = render(
      <RoomActivityFeed entries={[{ ...entry, automatic: { camera: 'Pantry' } }]} />,
    );
    expect(container.querySelector('.room-feed-txt')?.textContent).toBe(
      'Camera adjusted Soap · Updated automatically by Pantry',
    );
    expect(screen.queryByText(/Someone/)).toBeNull();
  });

  it('falls back to "a camera" when the camera could not be read', () => {
    render(<RoomActivityFeed entries={[{ ...entry, automatic: { camera: null } }]} />);
    expect(screen.getByText(/Updated automatically by a camera/)).toBeTruthy();
  });

  it('keeps a person-approved camera change as it was', () => {
    render(<RoomActivityFeed entries={[{ ...entry, actorName: 'Alex' }]} />);
    expect(screen.getByText('Alex')).toBeTruthy();
    expect(screen.getByText(/· Camera/)).toBeTruthy();
    expect(screen.queryByText(/Updated automatically/)).toBeNull();
  });
});

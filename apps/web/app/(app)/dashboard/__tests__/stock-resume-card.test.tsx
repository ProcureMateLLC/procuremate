import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { buildStockResume } from '@/lib/onboarding/stock-resume';
import { CAMERA_WITHOUT_ITEMS_NOTE, StockResumeCard } from '../stock-resume-card';

const buildings = [
  { id: 'b1', name: 'Main building' },
  { id: 'b2', name: 'Annex' },
];

function resumeFor(roomCount: number, cameraRoomIds: string[] = [], buildingCount = 1) {
  return buildStockResume({
    rooms: Array.from({ length: roomCount }, (_, i) => ({
      id: `r${i + 1}`,
      name: `Room ${i + 1}`,
      buildingId: 'b1',
    })),
    buildings: buildings.slice(0, buildingCount),
    stockedRoomIds: new Set(),
    cameraRoomIds: new Set(cameraRoomIds),
  });
}

describe('StockResumeCard', () => {
  it('lists each room with an add action scoped to that room', () => {
    render(<StockResumeCard resume={resumeFor(2)} />);
    const card = screen.getByRole('region', { name: 'Rooms still to stock' });
    const rows = within(card).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('Room 1')).toBeInTheDocument();
    expect(within(rows[0]!).getByRole('link', { name: 'Add items to Room 1' })).toHaveAttribute(
      'href',
      '/locations/r1?action=snap',
    );
    expect(within(card).queryByRole('link', { name: /See all/ })).toBeNull();
    expect(within(card).queryByText(CAMERA_WITHOUT_ITEMS_NOTE)).toBeNull();
  });

  it('says a camera cannot track specific items in a room with no item list', () => {
    render(<StockResumeCard resume={resumeFor(2, ['r2'])} />);
    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]!).queryByText(CAMERA_WITHOUT_ITEMS_NOTE)).toBeNull();
    expect(within(rows[1]!).getByText(CAMERA_WITHOUT_ITEMS_NOTE)).toBeInTheDocument();
  });

  it('caps the list and sends the rest to Locations', () => {
    render(<StockResumeCard resume={resumeFor(7)} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByRole('link', { name: 'See all in Locations →' })).toHaveAttribute(
      'href',
      '/locations',
    );
  });

  it('names the building only when there are several', () => {
    const { unmount } = render(<StockResumeCard resume={resumeFor(1, [], 1)} />);
    expect(screen.queryByText('Main building')).toBeNull();
    unmount();
    render(<StockResumeCard resume={resumeFor(1, [], 2)} />);
    expect(screen.getByText('Main building')).toBeInTheDocument();
  });

  it('renders nothing once every room has items', () => {
    const { container } = render(<StockResumeCard resume={resumeFor(0)} />);
    expect(container).toBeEmptyDOMElement();
  });
});

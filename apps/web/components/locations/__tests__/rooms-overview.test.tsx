import { fireEvent, render, screen, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { countLine, RoomsOverview } from '../rooms-overview';
import type { BuildingRollup, RoomRowData } from '@/lib/locations/room-overview';

let params = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useSearchParams: () => {
    const query = useSyncExternalStore(
      (notify) => {
        window.addEventListener('popstate', notify);
        return () => window.removeEventListener('popstate', notify);
      },
      () => params.toString(),
    );
    return new URLSearchParams(query);
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
function room(id: string, name: string, lowCount = 0): RoomRowData {
  return {
    id,
    name,
    buildingName: 'Main',
    itemCount: 4,
    critCount: 0,
    moveCount: 0,
    lowCount,
    parSet: 4,
    parTotal: 4,
    cameraLive: false,
    cameraLastSeenAt: null,
    lastActivity: null,
  };
}
const rollups: BuildingRollup[] = [
  {
    key: 'b1',
    buildingId: 'b1',
    buildingName: 'Main',
    rooms: [room('r1', 'Kitchen', 2), room('r2', 'Linen')],
    critical: 0,
    move: 0,
    low: 2,
    items: 8,
    parSet: 8,
    parTotal: 8,
  },
  {
    key: 'b2',
    buildingId: 'b2',
    buildingName: 'Garden',
    rooms: [{ ...room('r3', 'Kitchen'), buildingName: 'Garden' }],
    critical: 0,
    move: 0,
    low: 0,
    items: 4,
    parSet: 4,
    parTotal: 4,
  },
  {
    key: 'b3',
    buildingId: 'b3',
    buildingName: 'New building',
    rooms: [],
    critical: 0,
    move: 0,
    low: 0,
    items: 0,
    parSet: 0,
    parTotal: 0,
  },
];
beforeEach(() => {
  vi.restoreAllMocks();
  params = new URLSearchParams();
  window.history.replaceState(null, '', '/inventory');
  const replaceState = window.history.replaceState.bind(window.history);
  // Next's native-history integration publishes URL changes to useSearchParams.
  vi.spyOn(window.history, 'replaceState').mockImplementation((data, unused, url) => {
    replaceState(data, unused, url);
    params = new URLSearchParams(window.location.search);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
});

describe('RoomsOverview', () => {
  it('gives attention shortcuts and full cards the same destination', () => {
    render(<RoomsOverview rollups={rollups} />);
    const shortcuts = screen.getByRole('region', { name: '1 room needs attention' });
    expect(
      within(shortcuts).getByRole('link', { name: 'Open room: Kitchen, Main' }),
    ).toHaveAttribute('href', '/locations/r1');
    expect(screen.getAllByRole('link', { name: 'Open room: Kitchen, Main' })).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Open room: Kitchen, Garden' })).toHaveAttribute(
      'href',
      '/locations/r3',
    );
  });
  it('searches rooms and buildings, hides shortcut duplicates and clears no-result searches', () => {
    render(<RoomsOverview rollups={rollups} />);
    const search = screen.getByRole('searchbox', { name: 'Find a room or building' });
    fireEvent.change(search, { target: { value: 'garden' } });
    expect(screen.queryByRole('region', { name: /needs attention/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Open room:/ })).toHaveLength(1);
    expect(window.location.search).toContain('roomQuery=garden');
    fireEvent.change(search, { target: { value: 'nothing matches' } });
    expect(screen.getByText('No rooms found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.getByRole('heading', { name: 'New Building' })).toBeInTheDocument();
  });
  it('filters by existing stock attention and can return to all rooms', () => {
    render(<RoomsOverview rollups={rollups} />);
    fireEvent.click(screen.getByRole('button', { name: /Needs attention/ }));
    expect(screen.getAllByRole('link', { name: /Open room:/ })).toHaveLength(1);
    expect(screen.queryByRole('region', { name: /needs attention/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All rooms' }));
    expect(screen.getAllByRole('link', { name: /Open room:/ })).toHaveLength(4);
  });
  it('restores room filters from the URL and honors the building scope', () => {
    params = new URLSearchParams('view=room&building=b2&roomQuery=kitchen');
    render(<RoomsOverview rollups={rollups} />);
    expect(screen.getByRole('searchbox')).toHaveValue('kitchen');
    expect(screen.getAllByRole('link', { name: /Open room:/ })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Open room: Kitchen, Garden' })).toHaveAttribute(
      'href',
      '/locations/r3',
    );
  });
  it('caps shortcuts so a large facility still sees its room browser', () => {
    const many = {
      ...rollups[0]!,
      rooms: Array.from({ length: 12 }, (_, i) => room(`r${i}`, `Room ${i}`, 1)),
    };
    render(<RoomsOverview rollups={[many]} />);
    const shortcuts = screen.getByRole('region', { name: '12 rooms need attention' });
    expect(within(shortcuts).getAllByRole('link')).toHaveLength(4);
    fireEvent.click(within(shortcuts).getByRole('button', { name: 'Show all 12 rooms' }));
    expect(screen.getAllByRole('link', { name: /Open room:/ })).toHaveLength(12);
  });
});

describe('countLine', () => {
  it.each([
    [2, 1, '2 buildings · 1 room'],
    [1, 3, '1 building · 3 rooms'],
    [1, 1, '1 building · 1 room'],
    [0, 0, '0 buildings · 0 rooms'],
  ])('%i buildings and %i rooms read "%s"', (buildings, rooms, line) => {
    expect(countLine(buildings, rooms)).toBe(line);
  });
});

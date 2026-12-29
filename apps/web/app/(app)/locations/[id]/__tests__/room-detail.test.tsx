import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render as renderView, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { RoomDetail } from '../room-detail';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('@/components/inventory/snap-shelf-modal', () => ({ SnapShelfModal: () => null }));
vi.mock('@/components/inventory/inventory-list', () => ({ InventoryList: () => null }));
vi.mock('@/components/locations/room-qr-card', () => ({ RoomQrCard: () => null }));
vi.mock('@/components/chat/argus-page-chips', () => ({ ArgusPageChips: () => null }));

const props: Parameters<typeof RoomDetail>[0] = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  room: { id: 'room-1', name: 'Pantry', buildingId: null, buildingName: null, isReserved: false },
  canManage: true,
  buildings: [],
  items: [],
  listRows: [],
  locationOptions: [],
  categoryOptions: [],
  activity: [],
  cameras: [
    {
      id: 'camera-1',
      label: 'Pantry 1',
      connectionType: 'rtsp',
      paused: false,
      clipConsentNeeded: false,
      snapshotUrl: null,
    },
    {
      id: 'camera-2',
      label: 'Pantry 2',
      connectionType: 'webcam',
      paused: false,
      clipConsentNeeded: false,
      snapshotUrl: '/snapshot.jpg',
    },
  ],
};

function render(ui: ReactElement) {
  const client = new QueryClient();
  return renderView(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/locations/room-1');
});

describe('room cameras', () => {
  it('renders every camera, with a retired browser camera pointing only to its removal', () => {
    render(<RoomDetail {...props} />);
    expect(
      screen.getByText('Changes from these cameras need review before stock counts update.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review changes' })).toHaveAttribute(
      'href',
      '/inventory/review',
    );
    const network = within(screen.getByRole('region', { name: 'Pantry 1 live view' }));
    expect(network.getByText('View on the facility computer')).toBeInTheDocument();
    expect(network.queryByText(/waiting for the first snapshot/i)).not.toBeInTheDocument();
    expect(network.getByRole('link', { name: 'All cameras' })).toHaveAttribute('href', '/camera');
    const browser = within(screen.getByRole('region', { name: 'Pantry 2' }));
    expect(browser.getByRole('img')).toHaveAttribute('src', '/snapshot.jpg');
    // The snapshots page was retired with browser capture.
    expect(browser.queryByRole('link', { name: 'View snapshots' })).not.toBeInTheDocument();
    // A browser camera with a saved snapshot is still retired: the room page says
    // so, the same as the Cameras page, and points to removing it there.
    expect(browser.getByText(/pantry 2 · last saved snapshot/i)).toBeInTheDocument();
    expect(browser.getByText(/no longer supported/i)).toBeInTheDocument();
    expect(browser.getByRole('link', { name: 'Go to Cameras to remove it' })).toHaveAttribute(
      'href',
      '/camera',
    );
    expect(screen.getByRole('link', { name: 'Add camera' })).toHaveAttribute(
      'href',
      '/camera/connect?room=room-1&roomName=Pantry',
    );
    expect(screen.queryByRole('link', { name: 'Change camera' })).not.toBeInTheDocument();
  });

  it('never links a camera to a retired browser-capture page', () => {
    // Add camera is the one way to add a camera, whether or not Helper setup is
    // switched on: /camera/connect explains the gate itself.
    const { container } = render(<RoomDetail {...props} />);
    expect(screen.queryByRole('link', { name: 'Use this device' })).not.toBeInTheDocument();
    expect(container.querySelector('a[href^="/camera/add"]')).toBeNull();
    expect(container.querySelector('a[href*="/webcam"]')).toBeNull();
  });

  it('says a legacy browser camera without a saved snapshot will not take any more', () => {
    render(
      <RoomDetail
        {...props}
        cameras={[
          {
            id: 'camera-2',
            label: 'Pantry 2',
            connectionType: 'phone',
            paused: false,
            clipConsentNeeded: false,
            snapshotUrl: null,
          },
        ]}
      />,
    );
    const browser = within(screen.getByRole('region', { name: 'Pantry 2' }));
    expect(browser.queryByText(/waiting for the first snapshot/i)).not.toBeInTheDocument();
    expect(browser.getByText('No saved snapshot from this camera.')).toBeInTheDocument();
    expect(browser.getByText(/no longer supported/i)).toBeInTheDocument();
    expect(browser.getByRole('link', { name: 'Go to Cameras to remove it' })).toHaveAttribute(
      'href',
      '/camera',
    );
  });

  it.each([
    [true, 'Camera paused', 'Resume monitoring'],
    [false, 'Needs your OK', 'Confirm the camera notice'],
  ])(
    'shows a camera missing its clip OK as paused (%s) or held from the row, even in a browser',
    (paused, title, action) => {
      // A plain browser runs no activity feed: the row's own status decides.
      render(
        <RoomDetail
          {...props}
          cameras={[{ ...props.cameras[0]!, paused, clipConsentNeeded: true }]}
        />,
      );
      const tile = within(screen.getByRole('region', { name: 'Pantry 1 live view' }));
      expect(tile.getAllByText(title).length).toBeGreaterThan(0);
      expect(tile.getByRole('button', { name: action })).toBeVisible();
      if (paused) {
        expect(tile.queryByText('Needs your OK')).toBeNull();
        expect(tile.queryByRole('button', { name: 'Confirm the camera notice' })).toBeNull();
      }
    },
  );

  it('keeps staff camera views read-only', () => {
    render(<RoomDetail {...props} canManage={false} />);
    expect(screen.getByRole('region', { name: 'Pantry 2' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View cameras' })).toHaveAttribute(
      'href',
      '#room-cameras',
    );
    expect(screen.queryByRole('link', { name: 'Add camera' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Go to Cameras to remove it' }),
    ).not.toBeInTheDocument();
    // The retired line still ends on a step staff can take.
    expect(screen.getByText(/no longer supported/i)).toHaveTextContent(
      'Ask an owner or manager to remove it.',
    );
  });

  it('offers setup for a room with no cameras', () => {
    render(<RoomDetail {...props} cameras={[]} />);
    expect(screen.getByText('No camera connected to this room yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a camera' })).toHaveAttribute(
      'href',
      '/camera/connect?room=room-1&roomName=Pantry',
    );
  });

  it('keeps the camera above a single inventory/activity workspace', () => {
    render(<RoomDetail {...props} />);
    const camera = screen.getByRole('region', { name: 'Pantry 1 live view' });
    const workspace = screen.getByRole('tablist', { name: 'Room details' });
    expect(
      camera.compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(camera).not.toHaveClass('is-thumbnail');
    expect(screen.getByRole('tab', { name: 'Inventory' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('region', { name: 'Recent activity' })).not.toBeInTheDocument();
  });

  it('switches to activity in the same space and keeps staged inventory edits', () => {
    const editable = {
      ...props,
      items: [
        {
          id: 'item-1',
          name: 'Soap',
          quantity: 12,
          par: 10,
          reorderPoint: 10,
          verdict: 'ok' as const,
        },
      ],
    };
    const { rerender } = render(<RoomDetail {...editable} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit inventory and target levels' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Target level for Soap' }), {
      target: { value: '15' },
    });
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Activity' }), {
      button: 0,
      ctrlKey: false,
    });
    expect(window.location.search).toBe('?view=activity');
    rerender(<RoomDetail {...editable} />);
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Recent activity' })).toHaveTextContent(
      'No activity yet.',
    );
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Inventory' }), {
      button: 0,
      ctrlKey: false,
    });
    rerender(<RoomDetail {...editable} />);
    expect(screen.getByRole('spinbutton', { name: 'Target level for Soap' })).toHaveValue(15);
    expect(window.location.search).toBe('');
  });

  it('honors the activity URL and preserves the unavailable state', () => {
    window.history.replaceState(null, '', '/locations/room-1?view=activity');
    render(<RoomDetail {...props} activityUnavailable />);
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Activity unavailable right now.')).toBeInTheDocument();
  });
});

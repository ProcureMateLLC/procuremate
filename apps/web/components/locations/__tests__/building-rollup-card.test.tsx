import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BuildingRollupCard, type BuildingRollup } from '../building-rollup-card';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));

const rollup: BuildingRollup = {
  key: 'b1',
  buildingId: 'b1',
  buildingName: 'Main',
  critical: 0,
  move: 0,
  low: 0,
  items: 4,
  parSet: 4,
  parTotal: 4,
  rooms: [
    {
      id: 'r1',
      name: 'Clinic',
      buildingName: 'Main',
      itemCount: 4,
      critCount: 0,
      moveCount: 0,
      lowCount: 0,
      parSet: 4,
      parTotal: 4,
      cameraLive: false,
      cameraLastSeenAt: null,
      lastActivity: null,
    },
  ],
};

describe('BuildingRollupCard', () => {
  it('shows healthy rooms immediately with one large, clearly labeled room link', () => {
    render(<BuildingRollupCard rollup={rollup} />);
    expect(screen.getByRole('link', { name: 'Open room: Clinic, Main' })).toHaveAttribute(
      'href',
      '/locations/r1',
    );
    expect(screen.getByText('Open room')).toBeInTheDocument();
    expect(screen.getByText('Fully stocked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Main' })).not.toBeInTheDocument();
  });
  it('preserves a separate camera setup link outside the room link', () => {
    // One way to add a camera: /camera/connect, whether or not Helper setup is
    // switched on for the session (the page explains the gate itself).
    render(<BuildingRollupCard rollup={rollup} canManage />);
    const camera = screen.getByRole('link', { name: 'Set up camera for Clinic' });
    expect(camera).toHaveAttribute('href', '/camera/connect?room=r1&roomName=Clinic');
    expect(camera.parentElement?.closest('a')).toBeNull();
    expect(screen.getByRole('button', { name: '＋ Add room' })).toBeInTheDocument();
  });
  it('does not show manager controls to staff', () => {
    render(<BuildingRollupCard rollup={rollup} />);
    expect(screen.queryByRole('link', { name: /Set up camera/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add room|Edit Main/ })).not.toBeInTheDocument();
  });
  it('keeps empty buildings visible without a healthy claim', () => {
    render(
      <BuildingRollupCard
        rollup={{ ...rollup, rooms: [], items: 0, parSet: 0, parTotal: 0 }}
        canManage
      />,
    );
    expect(screen.getByText(/No rooms yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Stocked|Fully stocked/)).not.toBeInTheDocument();
  });
});

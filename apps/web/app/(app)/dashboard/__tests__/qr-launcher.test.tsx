import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QrLauncher } from '../qr-launcher';

vi.mock('@/components/locations/room-qr-card', () => ({ RoomQrCard: () => null }));
vi.mock('@/components/locations/room-qr-batch', () => ({ RoomQrBatch: () => null }));

const buildings = [
  {
    id: 'b1',
    name: 'Main Building',
    rooms: [{ id: 'r1', name: 'Pantry' }],
  },
];

describe('QrLauncher deep links', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('opens the picker from an initial signal and preserves first-open instructions', () => {
    render(<QrLauncher buildings={buildings} initialOpen />);

    expect(screen.getByRole('dialog', { name: /choose a room/i })).toBeInTheDocument();
    expect(screen.getByText('Print the QR code.')).toBeInTheDocument();
    expect(window.localStorage.getItem('pm.qr.seenIntro')).toBe('1');
  });

  it('does not repeat the introduction when the seen flag already exists', () => {
    window.localStorage.setItem('pm.qr.seenIntro', '1');

    render(<QrLauncher buildings={buildings} initialOpen />);

    expect(screen.getByRole('dialog', { name: /choose a room/i })).toBeInTheDocument();
    expect(screen.queryByText('Print the QR code.')).toBeNull();
  });

  it('keeps the visible button behavior when no deep-link signal is present', () => {
    render(<QrLauncher buildings={buildings} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'QR codes' }));

    expect(screen.getByRole('dialog', { name: /choose a room/i })).toBeInTheDocument();
    expect(screen.getByText('Print the QR code.')).toBeInTheDocument();
  });
});

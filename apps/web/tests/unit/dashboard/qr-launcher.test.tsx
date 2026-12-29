import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QrLauncher } from '@/app/(app)/dashboard/qr-launcher';

const buildings = [{ id: 'b1', name: 'Main House', rooms: [{ id: 'r1', name: 'Supply' }] }];

beforeEach(() => {
  window.localStorage.clear();
});

describe('QrLauncher', () => {
  it('renders the QR codes button', () => {
    render(<QrLauncher buildings={buildings} />);
    expect(screen.getByRole('button', { name: /qr codes/i })).toBeInTheDocument();
  });

  it('opens the picker with first-time instructions and the room list', () => {
    render(<QrLauncher buildings={buildings} />);
    fireEvent.click(screen.getByRole('button', { name: /qr codes/i }));
    // Room is listed
    expect(screen.getByRole('button', { name: /supply/i })).toBeInTheDocument();
    // First-time instructions present
    expect(screen.getByText(/hang it somewhere visible/i)).toBeInTheDocument();
  });

  it('hides the instructions once the intro has been seen', () => {
    window.localStorage.setItem('pm.qr.seenIntro', '1');
    render(<QrLauncher buildings={buildings} />);
    fireEvent.click(screen.getByRole('button', { name: /qr codes/i }));
    expect(screen.queryByText(/hang it somewhere visible/i)).toBeNull();
  });
});

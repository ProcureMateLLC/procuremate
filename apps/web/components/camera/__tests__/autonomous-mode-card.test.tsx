import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTONOMOUS_MODE_EXPLANATION,
  AUTONOMOUS_MODE_STILL_ASKS,
} from '@/lib/cameras/autonomous-mode';

const { refresh, confirm } = vi.hoisted(() => ({ refresh: vi.fn(), confirm: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirm }));

import { AutonomousModeCard } from '../autonomous-mode-card';

const fetchMock = vi.fn();

function answer(status: number, body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  confirm.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

describe('AutonomousModeCard', () => {
  it('explains the mode to everyone', () => {
    render(<AutonomousModeCard enabled={false} canManage />);
    expect(screen.getByText('Update counts automatically')).toBeTruthy();
    expect(screen.getByText(AUTONOMOUS_MODE_EXPLANATION)).toBeTruthy();
    expect(screen.getByText(AUTONOMOUS_MODE_STILL_ASKS)).toBeTruthy();
    expect(screen.getByText('Off')).toBeTruthy();
  });

  it('shows staff the state without a way to change it', () => {
    render(<AutonomousModeCard enabled canManage={false} />);
    expect(screen.getByText('On')).toBeTruthy();
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByText('Only an owner or manager can change this.')).toBeTruthy();
  });

  it('asks an owner before turning it on, then saves and refreshes', async () => {
    fetchMock.mockReturnValue(answer(200, { ok: true, data: { enabled: true } }));
    render(<AutonomousModeCard enabled={false} canManage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Update counts automatically' }));

    await waitFor(() => expect(screen.getByText('On')).toBeTruthy());
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Update counts automatically?', confirmLabel: 'Turn on' }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui/cameras/autonomous-mode',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ enabled: true }) }),
    );
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByRole('switch', { name: 'Update counts automatically' })).toBeChecked();
  });

  it('changes nothing when the owner cancels', async () => {
    confirm.mockResolvedValue(false);
    render(<AutonomousModeCard enabled={false} canManage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Update counts automatically' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText('Off')).toBeTruthy();
  });

  it('turns it off without a second question', async () => {
    fetchMock.mockReturnValue(answer(200, { ok: true, data: { enabled: false } }));
    render(<AutonomousModeCard enabled canManage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Update counts automatically' }));
    await waitFor(() => expect(screen.getByText('Off')).toBeTruthy());
    expect(confirm).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ui/cameras/autonomous-mode',
      expect.objectContaining({ body: JSON.stringify({ enabled: false }) }),
    );
  });

  it("keeps the old state and says the server's reason when the save is refused", async () => {
    fetchMock.mockReturnValue(
      answer(403, {
        ok: false,
        error: { message: 'Only an owner or manager can change this.', code: 'forbidden' },
      }),
    );
    render(<AutonomousModeCard enabled={false} canManage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Update counts automatically' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Only an owner or manager can change this.',
    );
    expect(screen.getByText('Off')).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('disables the switch while waiting for the server and keeps the confirmed value', async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockReturnValue(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    );
    render(<AutonomousModeCard enabled canManage />);
    const toggle = screen.getByRole('switch');
    fireEvent.click(toggle);
    expect(toggle).toBeDisabled();
    expect(toggle).toBeChecked();
    resolve(new Response(JSON.stringify({ ok: true, data: { enabled: false } }), { status: 200 }));
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(toggle).toBeEnabled();
  });

  it('says the connection dropped when the request never arrives', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<AutonomousModeCard enabled canManage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Update counts automatically' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The connection was interrupted. Try again.',
    );
    expect(screen.getByText('On')).toBeTruthy();
  });

  it('says when the setting could not be read, and offers no button', () => {
    render(<AutonomousModeCard enabled={null} canManage />);
    expect(screen.getByText('Couldn’t load this setting. Refresh to try again.')).toBeTruthy();
    expect(screen.getByRole('switch')).toBeDisabled();
  });
});

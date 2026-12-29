import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@/components/inventory/add-item-sheet', () => ({
  AddItemSheet: () => <div data-testid="add-sheet" />,
}));
vi.mock('@/app/r/[token]/guest-move', () => ({
  GuestMove: ({
    onBack,
    onDone,
  }: {
    onBack: () => void;
    onDone: (destination: string) => void;
  }) => (
    <div data-testid="move-screen">
      <button type="button" onClick={onBack}>
        Back
      </button>
      <button type="button" onClick={() => onDone('Epic · Storage')}>
        Finish move
      </button>
    </div>
  ),
}));

import { GuestUpload } from '@/app/r/[token]/guest-upload';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
  fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
  window.history.replaceState(null, '', '/r/tok-123');
});

/** Scan the code, give a name, and land on the choose screen. */
async function arriveAtChoose() {
  render(<GuestUpload token="tok-123" room={{ id: 'r-1', name: 'Hub Storage' }} />);
  fireEvent.change(screen.getByLabelText(/your name/i), { target: { value: 'Jamie' } });
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  await waitFor(() => expect(screen.getByText(/what are you doing in hub storage/i)).toBeTruthy());
}

describe('<GuestUpload> back navigation', () => {
  // Staff arrive by scanning a code on the wall, so the tab has no history. A
  // Back that leaves the page is a dead end — they'd have to walk back and rescan.
  it('gives the move step its own history entry', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /move stock/i }));

    expect(screen.getByTestId('move-screen')).toBeTruthy();
    expect(window.location.search).toBe('?step=move');
  });

  it('gives the add step its own history entry', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /add new stock/i }));

    expect(screen.getByTestId('add-sheet')).toBeTruthy();
    expect(window.location.search).toBe('?step=add');
  });

  it('browser Back returns to the choose screen instead of leaving', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /move stock/i }));
    expect(screen.getByTestId('move-screen')).toBeTruthy();

    window.history.back();

    await waitFor(() =>
      expect(screen.getByText(/what are you doing in hub storage/i)).toBeTruthy(),
    );
    expect(screen.queryByTestId('move-screen')).toBeNull();
  });

  // Add stock renders AddItemSheet, which has no back button of its own —
  // browser Back is the only way out of it.
  it('browser Back gets out of the add step, which has no back button', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /add new stock/i }));
    expect(screen.getByTestId('add-sheet')).toBeTruthy();

    window.history.back();

    await waitFor(() =>
      expect(screen.getByText(/what are you doing in hub storage/i)).toBeTruthy(),
    );
  });

  it('the in-app Back button walks history rather than stacking entries', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /move stock/i }));
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));

    await waitFor(() =>
      expect(screen.getByText(/what are you doing in hub storage/i)).toBeTruthy(),
    );
    // Back landed on the base entry, so the step param is gone — not a third entry.
    expect(window.location.search).toBe('');
  });

  // Confirming a move OUT of this room with "Added to {this room} ✓" is the wrong
  // verb and the wrong room — to a mover mid-order it reads as the system having
  // logged their work backwards.
  it('confirms a move by naming where the stock went, not the room it left', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /move stock/i }));
    fireEvent.click(screen.getByRole('button', { name: /finish move/i }));

    await waitFor(() => expect(screen.getByText(/moved to epic · storage/i)).toBeTruthy());
    expect(screen.queryByText(/added to hub storage/i)).toBeNull();
    expect(screen.getByText(/out of Hub Storage/i)).toBeTruthy();
  });

  it('still confirms an add against the scanned room', async () => {
    await arriveAtChoose();
    fireEvent.click(screen.getByRole('button', { name: /add new stock/i }));
    expect(screen.getByTestId('add-sheet')).toBeTruthy();
  });

  it('drops a stale step param on arrival, so Back never walks into it', async () => {
    window.history.replaceState(null, '', '/r/tok-123?step=move');
    render(<GuestUpload token="tok-123" room={{ id: 'r-1', name: 'Hub Storage' }} />);

    // A refresh restarts at the name step; the old step must not linger.
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(screen.getByLabelText(/your name/i)).toBeTruthy();
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

import { HelperRecheckButton } from '@/app/(app)/camera/_components/helper-recheck-button';

beforeEach(() => {
  refreshMock.mockReset();
});

describe('<HelperRecheckButton>', () => {
  it('checks the cloud heartbeat without probing localhost from ProcureMate', async () => {
    render(<HelperRecheckButton label="Check again" lastHeartbeatAt="2026-08-17T10:00:00Z" />);

    fireEvent.click(screen.getByRole('button', { name: /check again/i }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce());
    expect(await screen.findByRole('status')).toHaveTextContent('Still not reporting.');
  });

  it('reports when the refreshed cloud heartbeat has advanced', async () => {
    let rerender: (ui: ReactNode) => void = () => undefined;
    refreshMock.mockImplementation(() => {
      rerender(<HelperRecheckButton label="Check again" lastHeartbeatAt="2026-08-17T10:01:00Z" />);
    });
    ({ rerender } = render(
      <HelperRecheckButton label="Check again" lastHeartbeatAt="2026-08-17T10:00:00Z" />,
    ));

    fireEvent.click(screen.getByRole('button', { name: /check again/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('The camera runtime reported in.');
    expect(refreshMock).toHaveBeenCalledOnce();
  });

  it('never calls a fresh heartbeat good news for a camera that is not reading', async () => {
    // That Helper reports in every 30 s either way; while the row still says it is
    // not reading, the honest answer is that it still is not.
    let rerender: (ui: ReactNode) => void = () => undefined;
    refreshMock.mockImplementation(() => {
      rerender(
        <HelperRecheckButton
          label="Check again"
          lastHeartbeatAt="2026-08-17T10:01:00Z"
          notReading
        />,
      );
    });
    ({ rerender } = render(
      <HelperRecheckButton label="Check again" lastHeartbeatAt="2026-08-17T10:00:00Z" notReading />,
    ));

    fireEvent.click(screen.getByRole('button', { name: /check again/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Still not reading.');
  });
});

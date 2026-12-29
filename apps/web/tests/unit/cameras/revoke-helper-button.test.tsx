import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RevokeHelperButton } from '@/app/(app)/camera/_components/revoke-helper-button';

const { confirmMock, refreshMock } = vi.hoisted(() => ({
  confirmMock: vi.fn(),
  refreshMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmMock }));

beforeEach(() => {
  vi.restoreAllMocks();
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
  refreshMock.mockReset();
});

describe('<RevokeHelperButton>', () => {
  it('disconnects the runtime through the existing revoke endpoint with generic recovery copy', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    render(<RevokeHelperButton agentId="agent-1" />);
    fireEvent.click(screen.getByRole('button', { name: /disconnect runtime/i }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce());
    expect(confirmMock).toHaveBeenCalledWith({
      title: 'Disconnect this camera runtime?',
      description: expect.stringMatching(/stop reporting to this workspace.*reconnected/i),
      confirmLabel: 'Disconnect runtime',
      destructive: true,
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/agent-1/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
    });
  });

  it('does not disconnect when the administrator cancels', async () => {
    confirmMock.mockResolvedValue(false);
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    render(<RevokeHelperButton agentId="agent-1" />);
    fireEvent.click(screen.getByRole('button', { name: /disconnect runtime/i }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalledOnce());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });
});

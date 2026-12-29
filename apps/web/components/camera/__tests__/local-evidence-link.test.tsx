import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalEvidenceLink } from '../local-evidence-link';

const toastError = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ error: toastError, success: vi.fn() }),
}));

const openSpy = vi.fn();

beforeEach(() => {
  vi.restoreAllMocks();
  toastError.mockClear();
  openSpy.mockClear();
  vi.stubGlobal('open', openSpy);
  vi.stubGlobal('fetch', vi.fn());
});

function renderLink() {
  render(<LocalEvidenceLink agentId="agent-1" requestId="req-1" pairs={2} />);
}

describe('<LocalEvidenceLink>', () => {
  it('says where the pictures live before anyone clicks', () => {
    renderLink();
    expect(screen.getByRole('button', { name: /view before & after \(2 spots\)/i })).toBeEnabled();
    expect(screen.getByText(/stored on the facility computer/i)).toBeInTheDocument();
  });

  it('mints an event-only handoff, then opens the existing helper page', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { assertion: 'signed.assertion' } }),
    } as Response);
    renderLink();

    fireEvent.click(screen.getByRole('button', { name: /view before & after/i }));

    await waitFor(() =>
      expect(openSpy).toHaveBeenCalledWith(
        'http://127.0.0.1:47615/evidence/req-1#assertion=signed.assertion',
        '_blank',
        'noopener',
      ),
    );
    expect(fetch).toHaveBeenCalledWith(
      '/api/ui/cameras/evidence-session',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ agent_id: 'agent-1', agent_request_id: 'req-1' }),
      }),
    );
  });

  it('surfaces a mint failure instead of opening a dead page', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: { message: 'You cannot view camera review pictures.' },
        }),
    } as Response);
    renderLink();

    fireEvent.click(screen.getByRole('button', { name: /view before & after/i }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(openSpy).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it('carries the exact review page and event back from local evidence', async () => {
  vi.mocked(fetch).mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ ok: true, data: { assertion: 'signed.assertion' } }),
  } as Response);
  const returnTo = '/inventory/review?reviewPage=2&camera=camera-1#camera-review-result-2';
  render(<LocalEvidenceLink agentId="agent-1" requestId="req-2" pairs={1} returnTo={returnTo} />);
  fireEvent.click(screen.getByRole('button', { name: /view before & after/i }));
  await waitFor(() =>
    expect(openSpy).toHaveBeenCalledWith(
      `http://127.0.0.1:47615/evidence/req-2#assertion=signed.assertion&returnTo=${encodeURIComponent(returnTo)}`,
      '_blank',
      'noopener',
    ),
  );
});

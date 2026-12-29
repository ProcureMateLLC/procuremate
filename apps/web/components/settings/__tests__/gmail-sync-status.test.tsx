import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { GmailSyncStatus } from '../gmail-sync-status';
const fetcher = vi.fn<typeof fetch>();
const id = '11111111-1111-4111-8111-111111111111';
const progress = {
  connectionId: id,
  phase: 'history',
  coverageGaps: [],
  captureGaps: [],
  lastSuccessAt: null,
  nextPollAt: null,
  attempts: 0,
  error: null,
  pending: 4,
  review: 0,
  failed: 0,
};
beforeEach(() => {
  fetcher.mockReset();
  vi.stubGlobal('fetch', fetcher);
});
describe('actual mailbox progress', () => {
  it('shows persisted attachment and uncertain paid-result gaps with recovery guidance', async () => {
    fetcher.mockResolvedValue(
      Response.json({
        ok: true,
        data: {
          available: true,
          progress: {
            ...progress,
            captureGaps: ['missing_or_invalid_attachment', 'extraction_result_unknown'],
          },
        },
      }),
    );
    render(<GmailSyncStatus id={id} active />);
    expect(await screen.findByText(/An attachment is missing or invalid/)).toBeInTheDocument();
    expect(screen.getByText(/without repeating the paid call/)).toBeInTheDocument();
  });
  it('distinguishes pending candidates from review and complete spend', async () => {
    fetcher
      .mockResolvedValueOnce(Response.json({ ok: true, data: { available: true, progress } }))
      .mockResolvedValueOnce(
        Response.json({
          ok: true,
          data: { available: true, progress: { ...progress, phase: 'idle', pending: 5 } },
        }),
      );
    render(<GmailSyncStatus id={id} active />);
    expect(await screen.findByText(/4 message candidates waiting/)).toBeInTheDocument();
    expect(screen.getByText(/not complete spending coverage/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check selected mail' }));
    expect(await screen.findByText(/5 message candidates waiting/)).toBeInTheDocument();
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      body: '{"action":"check"}',
    });
  });
  it('does not invent zero or caught-up status on failure', async () => {
    fetcher.mockResolvedValue(new Response(null, { status: 503 }));
    render(<GmailSyncStatus id={id} active />);
    expect(await screen.findByRole('alert')).toHaveTextContent('progress could not be loaded');
    expect(screen.queryByText(/0 message candidates/)).not.toBeInTheDocument();
  });
  it('preserves visible gaps and stops manual reads on paused connections', async () => {
    fetcher.mockResolvedValue(
      Response.json({
        ok: true,
        data: {
          available: true,
          progress: {
            ...progress,
            coverageGaps: ['history_expired'],
            error: 'retry_exhausted',
            attempts: 5,
          },
        },
      }),
    );
    render(<GmailSyncStatus id={id} active={false} />);
    expect(await screen.findByRole('button', { name: 'Check selected mail' })).toBeDisabled();
    expect(screen.getByText(/bounded rescan cannot prove complete coverage/)).toBeInTheDocument();
    expect(screen.getByText(/Automatic retries stopped/)).toBeInTheDocument();
  });
});

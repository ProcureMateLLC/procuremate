import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CloverConnection } from '../clover-connection';
const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetcher);
  fetcher.mockReset();
});
const view = (available: boolean) =>
  Response.json({
    ok: true,
    data: {
      available,
      captureAvailable: false,
      environment: available ? 'sandbox' : null,
      connections: [],
    },
  });
it('does not assert a connection from a forged callback result', async () => {
  fetcher.mockResolvedValue(view(true));
  render(<CloverConnection result="connected" />);
  await screen.findByRole('button', { name: 'Connect Clover' });
  expect(screen.queryByText(/Clover connected\./)).not.toBeInTheDocument();
});
it('requires explicit rights and blocks a substituted authorization URL', async () => {
  fetcher.mockResolvedValueOnce(view(true)).mockResolvedValueOnce(
    Response.json({
      ok: true,
      data: { authorizationUrl: 'https://attacker.example/oauth/v2/authorize' },
    }),
  );
  render(<CloverConnection />);
  const button = await screen.findByRole('button', { name: 'Connect Clover' });
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(button);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toMatchObject({
    historyDays: 0,
    sourceRights: true,
    acknowledged: true,
    ownAnalytics: true,
    environment: 'sandbox',
  });
  expect(await screen.findByRole('status')).toHaveTextContent('could not start');
});
it('keeps manual/upload alternatives available while native connection is off', async () => {
  fetcher.mockResolvedValue(view(false));
  render(<CloverConnection />);
  expect(
    await screen.findByText(/Continue with manual counts and file uploads/),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Connect Clover' })).not.toBeInTheDocument();
});

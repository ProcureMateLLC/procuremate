import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const captureException = vi.fn();
const setTag = vi.fn();
vi.mock('@sentry/nextjs', () => ({
  captureException: (e: unknown) => captureException(e) as unknown,
  withScope: (cb: (scope: { setTag: (k: string, v: string) => void }) => void) =>
    cb({ setTag: (k: string, v: string) => setTag(k, v) as unknown }),
}));

import AppError from '@/app/(app)/error';
import { RequestIdProvider } from '@/components/observability/request-id-provider';

function renderBoundary(requestId: string | null, error: Error & { digest?: string }) {
  const reset = vi.fn();
  render(
    <RequestIdProvider value={requestId}>
      <AppError error={error} reset={reset} />
    </RequestIdProvider>,
  );
  return { reset };
}

beforeEach(() => {
  captureException.mockReset();
  setTag.mockReset();
});

describe('app-shell error boundary', () => {
  it('quotes the correlation id so support can find the request', () => {
    renderBoundary('req-visible-123', new Error('boom'));

    expect(screen.getByText('req-visible-123')).toBeInTheDocument();
  });

  it('reports the error to Sentry tagged with the same id', () => {
    // A boundary HANDLES the error, so Sentry's global handler never sees it.
    // Without this every app-shell crash is invisible.
    const error = new Error('boom');
    renderBoundary('req-visible-123', error);

    expect(captureException).toHaveBeenCalledWith(error);
    expect(setTag).toHaveBeenCalledWith('request_id', 'req-visible-123');
    expect(setTag).toHaveBeenCalledWith('boundary', 'app-shell');
  });

  it('falls back to the digest when no correlation id reached the client', () => {
    const error = Object.assign(new Error('boom'), { digest: 'digest-abc' });
    renderBoundary(null, error);

    expect(screen.getByText('digest-abc')).toBeInTheDocument();
  });

  it('shows no reference line when there is nothing to quote', () => {
    renderBoundary(null, new Error('boom'));

    expect(screen.queryByText(/send us this reference/)).not.toBeInTheDocument();
  });

  it('does not leak the raw error message to the user', () => {
    // Server messages can carry internals. Next.js redacts them in production;
    // not rendering them at all means that is not the only thing standing
    // between an internal string and a shelter volunteer's screen.
    renderBoundary('req-1', new Error('connection string postgres://user:pw@host'));

    expect(screen.queryByText(/postgres:\/\//)).not.toBeInTheDocument();
  });

  it('lets the user retry without a full reload', () => {
    const { reset } = renderBoundary('req-1', new Error('boom'));

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(reset).toHaveBeenCalledOnce();
  });

  it('offers a way out when retrying will not help', () => {
    renderBoundary('req-1', new Error('boom'));

    expect(screen.getByRole('link', { name: 'Go to dashboard' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
  });
});

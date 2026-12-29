import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReportBugButton } from '../report-bug-button';

const attachTo = vi.fn<(el: Element) => () => void>(() => vi.fn());
const getFeedback = vi.fn<() => { attachTo: typeof attachTo } | undefined>(() => ({ attachTo }));

vi.mock('@sentry/nextjs', () => ({
  getFeedback: () => getFeedback(),
}));

beforeEach(() => {
  attachTo.mockClear();
  getFeedback.mockReset();
  getFeedback.mockReturnValue({ attachTo });
});

describe('<ReportBugButton>', () => {
  it('attaches the Sentry feedback dialog to its own button', async () => {
    render(<ReportBugButton />);
    const button = screen.getByRole('button', { name: /report a bug/i });

    await waitFor(() => expect(attachTo).toHaveBeenCalledTimes(1));
    expect(attachTo.mock.calls[0]?.[0]).toBe(button);
    await waitFor(() => expect(button).not.toBeDisabled());
  });

  it('unsubscribes on unmount so a remount does not double-bind', async () => {
    const unsubscribe = vi.fn();
    attachTo.mockReturnValueOnce(unsubscribe);

    const { unmount } = render(<ReportBugButton />);
    await waitFor(() => expect(attachTo).toHaveBeenCalled());
    unmount();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('disables the button and says so when Sentry is not configured', () => {
    getFeedback.mockReturnValue(undefined);

    render(<ReportBugButton />);

    expect(screen.getByRole('button', { name: /report a bug/i })).toBeDisabled();
    expect(screen.getByText(/isn't available in this environment/i)).toBeInTheDocument();
    expect(attachTo).not.toHaveBeenCalled();
  });
});

describe('Sentry feedback wiring', () => {
  /**
   * Guard for the reason this component exists: if `autoInject` comes back,
   * the SDK re-adds its own floating bottom-right button and we are back to
   * two entry points, one of which covers page content.
   */
  it('leaves autoInject off so the SDK does not re-add a floating button', () => {
    const source = readFileSync(join(process.cwd(), 'instrumentation-client.ts'), 'utf8');
    const config = source.slice(source.indexOf('Sentry.feedbackIntegration('));

    expect(config).toContain('autoInject: false');
  });
});

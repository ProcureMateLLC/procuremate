import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getVerticalConfig } from '@procuremate/shared-types';
import { MonitoringNoticeStep } from '../monitoring-notice-step';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

afterEach(() => {
  cleanup();
});

function renderStep(step: 'hidden' | 'acknowledge' | 'reacknowledge' | 'reprint', title?: string) {
  return render(
    <MonitoringNoticeStep
      step={step}
      vertical="nursing_home"
      facilityName="Maple Park"
      title={title}
    />,
  );
}

describe('MonitoringNoticeStep (PM-641)', () => {
  it('renders nothing when the workspace has no camera journey', () => {
    const { container } = renderStep('hidden');
    expect(container.innerHTML).toBe('');
  });

  it('is an inline step, not a page-blocking dialog', () => {
    renderStep('acknowledge');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
  });

  it('asks again, as a changed notice, when the workspace acknowledged an older one', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    // The setup completion's own title never hides that the notice changed.
    renderStep('reacknowledge', 'Before you go: post this notice');

    const heading = screen.getByRole('heading', { name: 'The monitoring notice changed' });
    expect(heading).toHaveClass('cam-flow-card-title');
    const lead = screen.getByText(
      'Print the new notice and post it in place of the old one in each camera’s area.',
    );
    expect(lead).toHaveClass('cam-flow-card-copy');
    expect(lead.className).not.toMatch(/navy|aqua|text-\[#/);
    expect(screen.getByText(getVerticalConfig('nursing_home').signageTemplate)).toBeTruthy();

    // The same promise and button as the first time.
    const acknowledge = screen.getByRole('button', { name: 'Acknowledge' });
    expect(acknowledge).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /i will post this notice/i }));
    await user.click(acknowledge);
    expect(fetchMock).toHaveBeenCalledWith('/api/signage/acknowledge', { method: 'POST' });
    expect(await screen.findByRole('status')).toHaveTextContent(/saved/i);
  });

  it('previews the vertical’s notice and links to the printable page', () => {
    renderStep('acknowledge');
    expect(screen.getByText(getVerticalConfig('nursing_home').signageTemplate)).toBeTruthy();
    expect(screen.getByText('Maple Park')).toBeTruthy();
    const print = screen.getByRole('link', { name: /print notice/i });
    expect(print).toHaveAttribute('href', '/notice');
    expect(print).toHaveAttribute('target', '_blank');
  });

  it('records the acknowledgment only after the posting promise is ticked', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderStep('acknowledge');

    const acknowledge = screen.getByRole('button', { name: 'Acknowledge' });
    expect(acknowledge).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /i will post this notice/i }));
    await user.click(acknowledge);

    expect(fetchMock).toHaveBeenCalledWith('/api/signage/acknowledge', { method: 'POST' });
    // The save is confirmed out loud and focus lands on it, not on <body>.
    const saved = await screen.findByRole('status');
    expect(saved).toHaveTextContent(/saved\. you’ve agreed to post the monitoring notice/i);
    await waitFor(() => expect(saved).toHaveFocus());
    // Afterwards it stays re-printable as a one-line reminder.
    expect(screen.queryByRole('heading', { name: 'Post your monitoring notice' })).toBeNull();
    expect(screen.getByRole('link', { name: /print notice/i })).toHaveAttribute('href', '/notice');
  });

  it('colors the step with theme tokens, not fixed brand utilities', () => {
    renderStep('acknowledge');
    const promise = screen
      .getByText('I will post this notice in the monitored area.')
      .closest('label');
    expect(promise).toHaveClass('cam-notice-promise');
    expect(promise?.className).not.toMatch(/navy|aqua/);
    expect(screen.getByRole('checkbox').className).toBe('');
  });

  it('keeps the step open with a retry message when the save fails', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response('{}', { status: 500 }));
    renderStep('acknowledge');

    await user.click(screen.getByRole('checkbox', { name: /i will post this notice/i }));
    await user.click(screen.getByRole('button', { name: 'Acknowledge' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not save/i);
    // The existing camera error style (`--pm-err`), so it reads as an error.
    expect(alert).toHaveClass('cam-row-error');
    expect(screen.getByRole('heading', { name: 'Post your monitoring notice' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeEnabled();
  });

  it('re-prints from the reminder without asking again', () => {
    renderStep('reprint');
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('link', { name: /print notice/i })).toHaveAttribute('href', '/notice');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GmailMailbox } from '../gmail-mailbox';
const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetcher);
  fetcher.mockReset();
});
const view = (available: boolean) =>
  Response.json({ ok: true, data: { available, connections: [] } });
describe('native Gmail choices', () => {
  it('does not claim a connection solely from a forged callback query', async () => {
    fetcher.mockResolvedValue(view(true));
    render(<GmailMailbox result="connected" />);
    await screen.findByRole('button', { name: 'Connect Gmail / Google Workspace' });
    expect(
      screen.queryByText('Gmail connected. Your selected mailbox and permissions are saved.'),
    ).not.toBeInTheDocument();
  });
  it('keeps skip and upload available without a configured provider', async () => {
    fetcher.mockResolvedValue(view(false));
    render(<GmailMailbox optional />);
    expect(await screen.findByText(/Gmail connection is not available yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Upload purchase records/ })).toHaveAttribute(
      'href',
      '/reports/spend',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Skip email for now' }));
    expect(screen.queryByRole('heading', { name: /business email/ })).not.toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('discloses full read scope and requires explicit choices before starting', async () => {
    fetcher.mockResolvedValueOnce(view(true)).mockResolvedValueOnce(
      Response.json({
        ok: true,
        data: { authorizationUrl: 'https://attacker.example/authorize' },
      }),
    );
    render(<GmailMailbox />);
    const button = await screen.findByRole('button', { name: 'Connect Gmail / Google Workspace' });
    expect(button).toBeDisabled();
    expect(screen.getByText(/entire Gmail mailbox/)).toBeInTheDocument();
    expect(screen.getByText(/Message bodies are processed transiently/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Mailbox folders'), { target: { value: 'all_mail' } });
    fireEvent.change(screen.getByLabelText('Mailbox history'), { target: { value: '90' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toEqual({
      version: 'gmail-consent-v1',
      folders: 'all_mail',
      historyDays: 90,
      acknowledged: true,
      purpose: 'invoice_and_order_evidence',
      retention: 'transient_body_retained_business_evidence',
    });
    expect(await screen.findByText(/Could not start Gmail authorization/)).toBeInTheDocument();
  });
  it('reports unavailable reads and denied consent without claiming an empty or connected state', async () => {
    fetcher.mockResolvedValue(new Response(null, { status: 503 }));
    render(<GmailMailbox result="denied" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.getByRole('status')).toHaveTextContent('Google permission was declined');
    expect(screen.queryByText('Connected')).not.toBeInTheDocument();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { RetailerConnections, type ConnectionView } from '../retailer-connections';
import { retailerLabel, SUPPORTED_RETAILERS } from '@/lib/ordering/retailer';

const toast = { success: vi.fn(), error: vi.fn() };
vi.mock('@/components/ui/toast', () => ({ useToast: () => toast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const confirmFn = vi.fn();
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirmFn }));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const connected: ConnectionView[] = [
  { id: 'c-1', retailer: 'amazon', status: 'active', lastVerifiedAt: null },
];

describe('RetailerConnections', () => {
  it('shows the not-configured state when ordering is off', () => {
    render(<RetailerConnections connections={[]} enabled={false} testMode={false} />);
    expect(screen.getByText(/isn’t switched on/i)).toBeInTheDocument();
  });

  // Driven off SUPPORTED_RETAILERS, not a hardcoded list: asserting seven named
  // labels are present stays true when an eighth store is missing, which is the
  // exact dead end this guards — orderable, but with no card to connect it.
  it.each([...SUPPORTED_RETAILERS])('offers a card for %s', (key) => {
    render(<RetailerConnections connections={[]} enabled={true} testMode={false} />);
    expect(screen.getByText(retailerLabel(key))).toBeInTheDocument();
  });

  // Zinc cannot order these on the org's own account, so offering them would
  // promise a connection that can never work.
  it.each(['Costco', "Lowe's", 'Best Buy'])('does not offer %s', (label) => {
    render(<RetailerConnections connections={[]} enabled={true} testMode={false} />);
    expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it('marks a connected store and offers Disconnect (not Connect)', () => {
    render(<RetailerConnections connections={connected} enabled={true} testMode={false} />);
    const amazonCard = screen.getByText('Amazon').closest<HTMLElement>('.store-card')!;
    expect(within(amazonCard).getByText(/Connected/i)).toBeInTheDocument();
    expect(within(amazonCard).getByRole('button', { name: /Disconnect/i })).toBeInTheDocument();
    expect(
      within(amazonCard).queryByRole('button', { name: /^Connect$/i }),
    ).not.toBeInTheDocument();
  });

  it('shows the test-mode banner when in test mode', () => {
    render(<RetailerConnections connections={[]} enabled={true} testMode={true} />);
    expect(screen.getByText(/Test mode/i)).toBeInTheDocument();
  });

  it('opens an inline credential form and connects, sending only to the ordering endpoint', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { id: 'x' } }),
    });
    render(<RetailerConnections connections={[]} enabled={true} testMode={false} />);

    const walmartCard = screen.getByText('Walmart').closest<HTMLElement>('.store-card')!;
    fireEvent.click(within(walmartCard).getByRole('button', { name: /^Connect$/i }));

    fireEvent.change(within(walmartCard).getByLabelText(/Walmart account email/i), {
      target: { value: 'me@store.com' },
    });
    fireEvent.change(within(walmartCard).getByLabelText(/Walmart account password/i), {
      target: { value: 'pw123' },
    });
    fireEvent.click(within(walmartCard).getByRole('button', { name: /Connect Walmart/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/ordering/connections');
    const body = JSON.parse((init as RequestInit).body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ retailer: 'walmart', email: 'me@store.com', password: 'pw123' });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it('sends the authenticator setup key only when entered', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
    render(<RetailerConnections connections={[]} enabled={true} testMode={false} />);
    const card = screen.getByText('Walmart').closest<HTMLElement>('.store-card')!;
    fireEvent.click(within(card).getByRole('button', { name: /^Connect$/i }));
    fireEvent.change(within(card).getByLabelText(/Walmart account email/i), {
      target: { value: 'a@b.co' },
    });
    fireEvent.change(within(card).getByLabelText(/Walmart account password/i), {
      target: { value: 'pw' },
    });
    fireEvent.change(within(card).getByLabelText(/Authenticator setup key \(secret\)/i), {
      target: { value: 'JBSW Y3DP EHPK 3PXP' },
    });
    fireEvent.click(within(card).getByRole('button', { name: /Connect Walmart/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({ totpSecret: 'JBSW Y3DP EHPK 3PXP' });
  });

  it('explains the setup key, and refuses a 6-digit code before sending anything', () => {
    render(<RetailerConnections connections={[]} enabled={true} testMode={false} />);
    const card = screen.getByText('Walmart').closest<HTMLElement>('.store-card')!;
    fireEvent.click(within(card).getByRole('button', { name: /^Connect$/i }));
    expect(within(card).getByText(/Not the 6-digit code/i)).toBeInTheDocument();

    fireEvent.change(within(card).getByLabelText(/Walmart account email/i), {
      target: { value: 'a@b.co' },
    });
    fireEvent.change(within(card).getByLabelText(/Walmart account password/i), {
      target: { value: 'pw' },
    });
    fireEvent.change(within(card).getByLabelText(/Authenticator setup key \(secret\)/i), {
      target: { value: '654 321' },
    });
    fireEvent.click(within(card).getByRole('button', { name: /Connect Walmart/i }));

    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/one-time code/i));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets a connected store sign in again, with Disconnect still there', () => {
    render(<RetailerConnections connections={connected} enabled={true} testMode={false} />);
    const amazonCard = screen.getByText('Amazon').closest<HTMLElement>('.store-card')!;
    fireEvent.click(within(amazonCard).getByRole('button', { name: /Sign in again/i }));
    expect(within(amazonCard).getByLabelText(/Amazon account email/i)).toBeInTheDocument();
    expect(within(amazonCard).getByRole('button', { name: /Connect Amazon/i })).toBeInTheDocument();
    expect(within(amazonCard).getByRole('button', { name: /Disconnect/i })).toBeInTheDocument();
  });

  it('opens the store a failed order asked to reconnect', () => {
    render(
      <RetailerConnections
        connections={connected}
        enabled={true}
        testMode={false}
        reconnect="amazon"
      />,
    );
    const amazonCard = screen.getByText('Amazon').closest<HTMLElement>('.store-card')!;
    expect(within(amazonCard).getByLabelText(/Amazon account email/i)).toBeInTheDocument();
    expect(within(amazonCard).getByText(/couldn’t sign in/i)).toBeInTheDocument();
  });

  it('confirms before disconnecting', async () => {
    confirmFn.mockResolvedValue(true);
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true }) });
    render(<RetailerConnections connections={connected} enabled={true} testMode={false} />);
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/i }));
    await waitFor(() => expect(confirmFn).toHaveBeenCalled());
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/ordering/connections/c-1', { method: 'DELETE' }),
    );
  });
});

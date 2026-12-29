import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CountNowForm } from '../count-now-form';

const refresh = vi.fn();
const success = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success, error: vi.fn() }),
}));

const READING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOAP = '11111111-1111-4111-8111-111111111111';
const fetchMock = vi.fn();

beforeEach(() => {
  refresh.mockReset();
  success.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function reply(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: () => Promise.resolve(body) });
}

describe('CountNowForm', () => {
  it('counts the item through the reading’s count route, then refreshes', async () => {
    reply(200, { ok: true, data: { status: 'counted', quantity_on_hand: 2, replayed: false } });
    render(<CountNowForm resultId={READING} itemId={SOAP} unit="bottles" />);
    expect(screen.getByLabelText('How many bottles are here now?')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Count now' });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '2' } });
    fireEvent.click(button);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(`/api/inference-results/${READING}/count`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inventory_item_id: SOAP, counted_quantity: 2 }),
    });
    expect(success).toHaveBeenCalledWith('Counted 2');
  });

  it('counts the item alone when no camera reading is waiting (a camera drift write)', async () => {
    reply(200, { ok: true, data: { quantity_on_hand: 5, replayed: false } });
    render(<CountNowForm resultId={null} itemId={SOAP} unit="bottles" />);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe(`/api/inventory/${SOAP}/count`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body) as { counted_quantity: number; request_id: string };
    expect(body.counted_quantity).toBe(5);
    expect(body.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(success).toHaveBeenCalledWith('Counted 5');
  });

  it('takes zero as a real count: the shelf is empty', async () => {
    reply(200, { ok: true, data: { status: 'counted', quantity_on_hand: 0, replayed: false } });
    render(<CountNowForm resultId={READING} itemId={SOAP} unit="" />);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('retries a lost count response with the same identity, preserving later camera changes', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Response lost after commit'));
    reply(200, { ok: true, data: { quantity_on_hand: 4, replayed: true } });
    render(<CountNowForm resultId={null} itemId={SOAP} unit="bottles" />);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const bodies = fetchMock.mock.calls.map(
      (call) => JSON.parse((call[1] as { body: string }).body) as { request_id: string },
    );
    expect(bodies[1]?.request_id).toBe(bodies[0]?.request_id);
    expect(success).toHaveBeenCalledWith('Counted 4');
  });

  it('uses a new identity for an edited count and for the next successful count', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Response lost'));
    reply(200, { ok: true, data: { quantity_on_hand: 6 } });
    reply(200, { ok: true, data: { quantity_on_hand: 6 } });
    render(<CountNowForm resultId={null} itemId={SOAP} unit="bottles" />);
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await screen.findByRole('alert');
    fireEvent.change(input, { target: { value: '6' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: '6' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    const ids = fetchMock.mock.calls.map(
      (call) =>
        (JSON.parse((call[1] as { body: string }).body) as { request_id: string }).request_id,
    );
    expect(new Set(ids).size).toBe(3);
  });

  it('refuses a negative or fractional count before sending anything', () => {
    render(<CountNowForm resultId={READING} itemId={SOAP} unit="bottles" />);
    for (const value of ['-1', '1.5']) {
      fireEvent.change(screen.getByRole('spinbutton'), { target: { value } });
      expect(screen.getByRole('button', { name: 'Count now' })).toBeDisabled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the route’s refusal in its own words and does not refresh', async () => {
    reply(409, {
      ok: false,
      error: { message: 'Already reviewed', code: 'already_reviewed' },
    });
    render(<CountNowForm resultId={READING} itemId={SOAP} unit="bottles" />);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Already reviewed');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('names a package word in its label, and no noun for a one-at-a-time unit', () => {
    const labels: [string | null, string][] = [
      ['case', 'How many cases are here now?'],
      ['box', 'How many boxes are here now?'],
      ['each', 'How many are here now?'],
      ['ea', 'How many are here now?'],
      ['units', 'How many are here now?'],
      ['', 'How many are here now?'],
      [null, 'How many are here now?'],
    ];
    for (const [unit, label] of labels) {
      const { unmount } = render(<CountNowForm resultId={READING} itemId={SOAP} unit={unit} />);
      expect(screen.getByLabelText(label)).toBeInTheDocument();
      unmount();
    }
  });

  it('says so when ProcureMate cannot be reached', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<CountNowForm resultId={READING} itemId={SOAP} unit="bottles" />);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Count now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach ProcureMate');
  });
});

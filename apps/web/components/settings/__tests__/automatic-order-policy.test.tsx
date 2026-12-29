import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { AutomaticOrderPolicy, type AutomaticOrderPolicyProps } from '../automatic-order-policy';
import {
  automaticPolicyFixture,
  policyIds,
} from '@/lib/ordering/__tests__/automatic-policy-fixture';
const fetchMock = vi.fn<typeof fetch>();
function requestBody() {
  const body = fetchMock.mock.calls[0]?.[1]?.body;
  if (typeof body !== 'string') throw Error('Expected JSON request text');
  return JSON.parse(body) as unknown;
}
function props(): AutomaticOrderPolicyProps {
  const p = automaticPolicyFixture();
  p.mode = 'off';
  p.authorizedBy = null;
  p.authorizedAt = null;
  return {
    initial: p,
    items: [
      {
        id: policyIds.item,
        productId: policyIds.product,
        roomId: policyIds.room,
        destinationId: policyIds.destination,
        label: 'Fixture cable · Room A',
        baseUnit: 'each',
      },
    ],
    connections: [{ id: policyIds.connection, retailer: 'Fixture store', status: 'active' }],
    buildings: [
      {
        locationId: policyIds.destination,
        name: 'Fixture building',
        complete: true,
        preview: '1 Fixture St',
      },
    ],
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
describe('policy operator controls', () => {
  it('does not advertise an interactive editor before hydration', () => {
    const html = document.createElement('div');
    html.innerHTML = renderToString(<AutomaticOrderPolicy {...props()} initial={null} />);
    const button = Array.from(html.querySelectorAll('button')).find(
      (candidate) => candidate.textContent === 'Set limits',
    );
    expect(button).toBeDefined();
    expect(button).toBeDisabled();
  });

  it('defaults off with blank limits and makes no requests just by opening/restoring the editor', () => {
    render(<AutomaticOrderPolicy {...props()} initial={null} />);
    expect(screen.getByText('Off')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set limits' }));
    expect(screen.getByLabelText('Maximum per order, in currency units')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Enable policy' })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('requires mode choice and explicit unchecked consent; automatic copy has no per-order click', async () => {
    const p = props();
    fetchMock.mockResolvedValue(
      Response.json({
        ok: true,
        data: {
          policy: {
            ...p.initial,
            mode: 'automatic',
            revision: 3,
            authorizedBy: policyIds.actor,
            authorizedAt: '2026-10-26T12:00:00Z',
          },
        },
      }),
    );
    render(<AutomaticOrderPolicy {...p} />);
    expect(screen.getByRole('button', { name: 'Enable policy' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Policy mode'), { target: { value: 'automatic' } });
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Enable policy' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Pause policy' })).toBeInTheDocument(),
    );
    expect(requestBody()).toEqual({
      action: 'enable',
      expectedRevision: 2,
      mode: 'automatic',
      consent: true,
    });
    expect(screen.getByRole('status')).toHaveTextContent('not running yet');
  });
  it('saving an edit sends exact money and only save; editing never enables', async () => {
    const p = props();
    fetchMock.mockResolvedValue(
      Response.json({ ok: true, data: { policy: { ...p.initial, revision: 3 } } }),
    );
    render(<AutomaticOrderPolicy {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit policy' }));
    fireEvent.change(screen.getByLabelText('Maximum per order, in currency units'), {
      target: { value: '30.01' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits and turn off' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const sent = requestBody() as {
      action: string;
      config: { perOrderLimitMinor: string };
      mode?: unknown;
    };
    expect(sent.action).toBe('save');
    expect(sent.config.perOrderLimitMinor).toBe('3001');
    expect(sent.mode).toBeUndefined();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Policy is off'));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });
  it('rejects invalid decimals without rounding or network calls', () => {
    render(<AutomaticOrderPolicy {...props()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit policy' }));
    fireEvent.change(screen.getByLabelText('Maximum per order, in currency units'), {
      target: { value: '30.001' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits and turn off' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('pause requires no reconfirmation and shows failed status truthfully', async () => {
    const p = props();
    p.initial = automaticPolicyFixture();
    fetchMock.mockResolvedValue(
      Response.json({ ok: false, error: { message: 'Policy changed. Reload.' } }, { status: 409 }),
    );
    render(<AutomaticOrderPolicy {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause policy' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Policy changed'));
    expect(requestBody()).toEqual({
      action: 'pause',
      expectedRevision: 2,
    });
    expect(screen.getByText('Automatic policy enabled · version 2')).toBeInTheDocument();
  });
  it('unavailable never means off, and source labels are escaped', () => {
    const p = props();
    p.items[0]!.label = '<script>enable()</script>';
    const { container, rerender } = render(<AutomaticOrderPolicy {...p} />);
    expect(container.querySelector('script')).toBeNull();
    rerender(<AutomaticOrderPolicy {...p} unavailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('unavailable');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

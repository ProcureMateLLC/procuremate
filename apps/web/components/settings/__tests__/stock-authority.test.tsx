import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { StockAuthorityControls } from '../stock-authority';
const id = '11111111-1111-4111-8111-111111111111';
const view = {
  activationAvailable: true,
  issues: [],
  connections: [{ id, provider: 'clover', status: 'active' }],
  items: [
    {
      id,
      name: 'Bottles',
      quantity: 30,
      unit: 'bottle',
      receipts: [],
      mappings: [
        {
          connectionId: id,
          catalogId: 'SKU',
          variantKey: '500ml',
          fromUnit: 'bottle',
          numerator: '1',
          denominator: '1',
          version: id,
        },
      ],
      authority: null,
    },
  ],
  next: null,
};
afterEach(() => vi.unstubAllGlobals());
it('keeps unknown load separate from an empty source list', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  render(<StockAuthorityControls />);
  expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
  expect(screen.queryByText(/Connect an approved POS/)).not.toBeInTheDocument();
});
it('does not activate by default or invent a count or mapping conversion', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(Response.json({ data: { ...view, activationAvailable: false } })),
  );
  render(<StockAuthorityControls />);
  await screen.findByLabelText('POS connection');
  fireEvent.change(screen.getByLabelText('POS connection'), { target: { value: id } });
  fireEvent.change(screen.getByLabelText('Stock product'), { target: { value: id } });
  expect(screen.getByRole('button', { name: 'Confirm full count and activate' })).toBeDisabled();
  expect(screen.getByLabelText('Complete count or distinct removal quantity')).toHaveValue('');
});
it('reuses the exact command identity after a lost response and prevents a different action', async () => {
  const bodies: string[] = [];
  let attempts = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((_url, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (typeof init.body !== 'string') throw new Error('Expected serialized stock request');
        bodies.push(init.body);
        attempts++;
        return attempts === 1
          ? Promise.reject(new Error('response lost'))
          : Promise.resolve(Response.json({ data: { state: 'shadow' } }));
      }
      return Promise.resolve(Response.json({ data: view }));
    }),
  );
  render(<StockAuthorityControls />);
  await screen.findByLabelText('POS connection');
  fireEvent.change(screen.getByLabelText('POS connection'), { target: { value: id } });
  fireEvent.change(screen.getByLabelText('Stock product'), { target: { value: id } });
  fireEvent.click(screen.getByRole('button', { name: 'Keep in shadow mode' }));
  const retry = await screen.findByRole('button', { name: 'Retry pending request' });
  expect(screen.getByRole('button', { name: 'Keep in shadow mode' })).toBeDisabled();
  fireEvent.click(retry);
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[0]).toBe(bodies[1]);
  await screen.findByRole('status');
});

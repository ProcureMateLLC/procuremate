import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RestockAssistant } from '../restock-assistant';
import { MATE_ASK_EVENT } from '@/lib/chat/ask-event';

describe('Restock Argus integration', () => {
  it('sends the actual order quantities and seller into the existing Argus conversation', () => {
    const listener = vi.fn();
    window.addEventListener(MATE_ASK_EVENT, listener);
    render(
      <RestockAssistant
        lines={[
          {
            key: 'wipes',
            itemId: 'wipes',
            name: 'Wipes',
            category: null,
            vendorId: 'target',
            vendorName: 'Target',
            productUrl: 'https://www.target.com/p/wipes',
            packPrice: 5.49,
            packSize: 75,
            qty: 2,
            unitPrice: 5.49 / 75,
            recId: null,
          },
        ]}
      />,
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask Argus' }), {
      target: { value: 'Do we need this many?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask Argus' }));
    expect(listener).toHaveBeenCalledOnce();
    const event = listener.mock.calls[0]![0] as CustomEvent<{ prompt: string }>;
    expect(event.detail.prompt).toContain('Do we need this many?');
    expect(event.detail.prompt).toContain('2 packs of 75 (150 units), Target, $10.98');
    expect(event.detail.prompt).toContain('not yet purchased');
    window.removeEventListener(MATE_ASK_EVENT, listener);
  });

  it('words one pack and singly-sold items the way the person would', () => {
    // The prompt is posted into the chat as the person's own message, so it
    // must read right: never "1 packs", never "3 packs of 1".
    const listener = vi.fn();
    window.addEventListener(MATE_ASK_EVENT, listener);
    const line = {
      category: null,
      productUrl: null,
      recId: null,
    };
    render(
      <RestockAssistant
        lines={[
          {
            ...line,
            key: 'water',
            itemId: 'water',
            name: 'water',
            vendorId: 'costco',
            vendorName: 'Costco Business',
            packPrice: 6.3,
            packSize: 35,
            qty: 1,
            unitPrice: 0.18,
          },
          {
            ...line,
            key: 'cuff',
            itemId: 'cuff',
            name: 'Blood Pressure Cuff',
            vendorId: 'walmart',
            vendorName: 'Walmart',
            packPrice: 24,
            packSize: 1,
            qty: 3,
            unitPrice: 24,
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Check my order' }));
    const event = listener.mock.calls[0]![0] as CustomEvent<{ prompt: string }>;
    expect(event.detail.prompt).toContain(
      'water: 1 pack of 35 (35 units), Costco Business, $6.30.',
    );
    expect(event.detail.prompt).toContain('Blood Pressure Cuff: 3 units, Walmart, $72.00.');
    window.removeEventListener(MATE_ASK_EVENT, listener);
  });
});

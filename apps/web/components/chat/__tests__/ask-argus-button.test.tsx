import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { AskArgusButton } from '../ask-argus-button';
import { MATE_ASK_EVENT, type MateAskDetail } from '@/lib/chat/ask-event';

afterEach(cleanup);

describe('AskArgusButton', () => {
  it('dispatches pm:mate-ask carrying the prompt when clicked', () => {
    const spy = vi.fn();
    window.addEventListener(MATE_ASK_EVENT, spy);
    render(<AskArgusButton label="Ask about this item" prompt="Tell me about Gloves." />);

    fireEvent.click(screen.getByRole('button', { name: 'Ask about this item' }));

    expect(spy).toHaveBeenCalledTimes(1);
    const ev = spy.mock.calls[0]![0] as CustomEvent<MateAskDetail>;
    expect(ev.detail).toEqual({ prompt: 'Tell me about Gloves.' });
    window.removeEventListener(MATE_ASK_EVENT, spy);
  });
});

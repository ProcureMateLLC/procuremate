import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ArgusPageChips } from '../argus-page-chips';
import { MATE_ASK_EVENT, type MateAskDetail } from '@/lib/chat/ask-event';
import { roomPagePrompts } from '@/lib/chat/page-prompts';

function captureAsks(): { prompts: string[]; stop: () => void } {
  const prompts: string[] = [];
  const handler = (e: Event) => prompts.push((e as CustomEvent<MateAskDetail>).detail.prompt);
  window.addEventListener(MATE_ASK_EVENT, handler);
  return { prompts, stop: () => window.removeEventListener(MATE_ASK_EVENT, handler) };
}

const stops: (() => void)[] = [];
afterEach(() => {
  while (stops.length) stops.pop()?.();
});

describe('ArgusPageChips', () => {
  it('opens Argus with the chip prompt, through the shared ask event', () => {
    const cap = captureAsks();
    stops.push(cap.stop);
    render(
      <ArgusPageChips
        prompts={[{ label: "What's short here?", prompt: "What's short in Storage?" }]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: "What's short here?" }));
    expect(cap.prompts).toEqual(["What's short in Storage?"]);
  });

  it('renders one chip per prompt', () => {
    render(<ArgusPageChips prompts={roomPagePrompts('Storage')} />);
    expect(screen.getAllByRole('button')).toHaveLength(roomPagePrompts('Storage').length);
  });

  it('names the room in the chip that asks about it', () => {
    const cap = captureAsks();
    stops.push(cap.stop);
    render(<ArgusPageChips prompts={roomPagePrompts('Break Room')} />);
    fireEvent.click(screen.getByRole('button', { name: "What's in this room?" }));
    expect(cap.prompts[0]).toContain('Break Room');
  });

  it('shows the Ask Argus label', () => {
    render(<ArgusPageChips prompts={roomPagePrompts('Storage')} />);
    expect(screen.getByText('Ask Argus')).toBeInTheDocument();
  });

  // An empty row would render a stray label with nothing after it.
  it('renders nothing at all when there are no prompts', () => {
    const { container } = render(<ArgusPageChips prompts={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('reuses the conversation chip class so both read as the same affordance', () => {
    render(<ArgusPageChips prompts={[{ label: 'Ask', prompt: 'Ask something?' }]} />);
    expect(screen.getByRole('button', { name: 'Ask' })).toHaveClass('mate-suggest');
  });

  it('never dispatches until a chip is actually clicked', () => {
    const cap = captureAsks();
    stops.push(cap.stop);
    render(<ArgusPageChips prompts={roomPagePrompts('Storage')} />);
    expect(cap.prompts).toEqual([]);
  });
});

describe('dispatchMateAsk is SSR-safe', () => {
  it('does not throw when window is unavailable', async () => {
    const { dispatchMateAsk } = await import('@/lib/chat/ask-event');
    const original = globalThis.window;
    // @ts-expect-error — deliberately simulating the server environment
    delete globalThis.window;
    expect(() => dispatchMateAsk('hi')).not.toThrow();
    globalThis.window = original;
    vi.restoreAllMocks();
  });
});

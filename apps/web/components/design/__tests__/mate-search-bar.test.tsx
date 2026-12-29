import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, screen } from '@testing-library/react';
import { MateSearchBar } from '../mate-search-bar';
import { MATE_ASK_EVENT, type MateAskDetail } from '@/lib/chat/ask-event';
import type { UseMateChat } from '@/components/chat/use-mate-chat';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

const sendSpy = vi.fn().mockResolvedValue(undefined);

// Mutable so each test can flip `ready` and re-render without re-mocking the
// module; the mock hook always returns the current contents of this object.
let mockChat: UseMateChat;

function baseChat(overrides: Partial<UseMateChat> = {}): UseMateChat {
  return {
    threads: [],
    activeId: null,
    messages: [],
    draft: '',
    setDraft: vi.fn(),
    busy: false,
    loadingThread: false,
    ready: false,
    error: null,
    creditExhausted: false,
    activeTitle: 'Argus assistant',
    streaming: false,
    activity: null,
    attachment: null,
    attaching: false,
    stop: vi.fn(),
    openThread: vi.fn().mockResolvedValue(undefined),
    createThread: vi.fn().mockResolvedValue(null),
    send: sendSpy,
    attachFile: vi.fn().mockResolvedValue(undefined),
    clearAttachment: vi.fn(),
    confirmProposal: vi.fn().mockResolvedValue(undefined),
    cancelProposal: vi.fn().mockResolvedValue(undefined),
    togglePin: vi.fn().mockResolvedValue(undefined),
    archiveThread: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

// Only `useMateChat` is a runtime export consumed by MateSearchBar (the other
// import, `ThreadSummary`, is type-only), so the mock module needs nothing else.
vi.mock('@/components/chat/use-mate-chat', () => ({
  useMateChat: () => mockChat,
}));

afterEach(() => {
  cleanup();
  sendSpy.mockClear();
});

describe('MateSearchBar pm:mate-ask listener', () => {
  it('defers the auto-send until the chat hook reports ready, then sends exactly once', () => {
    // Start not-ready — mirrors the moment reveal() has just flipped `activated`
    // true and useMateChat's session-resume init effect hasn't settled yet.
    mockChat = baseChat({ ready: false });
    const { rerender } = render(<MateSearchBar />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent<MateAskDetail>(MATE_ASK_EVENT, {
          detail: { prompt: 'What is my par for gloves?' },
        }),
      );
    });

    // Not ready yet: the ask must be queued, not sent — sending here would race
    // openThread and have its streaming bubble replaced by the resumed thread.
    expect(sendSpy).not.toHaveBeenCalled();

    // Session resume settles: useMateChat now reports ready.
    mockChat = baseChat({ ready: true });
    rerender(<MateSearchBar />);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('What is my par for gloves?');
  });

  it('sends immediately when the chat hook is already ready', () => {
    mockChat = baseChat({ ready: true });
    render(<MateSearchBar />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent<MateAskDetail>(MATE_ASK_EVENT, {
          detail: { prompt: 'How much did we spend last month?' },
        }),
      );
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('How much did we spend last month?');
  });

  it('reveals the panel (adds is-open) so the reply never streams into a collapsed bar', () => {
    mockChat = baseChat({ ready: true });
    const { container } = render(<MateSearchBar />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent<MateAskDetail>(MATE_ASK_EVENT, {
          detail: { prompt: 'What is my par for gloves?' },
        }),
      );
    });

    const bar = container.querySelector('.mate-search');
    expect(bar).not.toBeNull();
    expect(bar?.classList.contains('is-open')).toBe(true);
  });

  it('defers the send while busy (send() would silently no-op and drop it), then sends once idle', () => {
    // Ready, but a prior turn is still streaming — send() no-ops on busy, so the
    // ask must stay queued rather than being cleared and lost.
    mockChat = baseChat({ ready: true, busy: true, draft: 'unsent text' });
    const { rerender } = render(<MateSearchBar />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent<MateAskDetail>(MATE_ASK_EVENT, {
          detail: { prompt: 'What is my par for gloves?' },
        }),
      );
    });

    expect(sendSpy).not.toHaveBeenCalled();

    // Argus finishes streaming: busy flips false, so the queued ask flushes.
    const setDraftSpy = vi.fn();
    mockChat = baseChat({
      ready: true,
      busy: false,
      draft: 'unsent text',
      setDraft: setDraftSpy,
    });
    rerender(<MateSearchBar />);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('What is my par for gloves?');
    // send() clears the composer draft internally in the real hook, assuming
    // draft === the message; flushPendingAsk restores whatever the user was
    // typing since we passed an explicit prompt instead.
    expect(setDraftSpy).toHaveBeenCalledWith('unsent text');
  });

  // send() posts into activeId, which still names the PREVIOUS thread until a
  // picked thread finishes loading — a queued page-chip ask would land there.
  it('defers the send while a picked thread is still loading, then sends once it lands', () => {
    mockChat = baseChat({ ready: true, loadingThread: true });
    const { rerender } = render(<MateSearchBar />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent<MateAskDetail>(MATE_ASK_EVENT, {
          detail: { prompt: 'What is my par for gloves?' },
        }),
      );
    });

    expect(sendSpy).not.toHaveBeenCalled();

    mockChat = baseChat({ ready: true, loadingThread: false });
    rerender(<MateSearchBar />);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('What is my par for gloves?');
  });
});

// Pasting a screenshot into the bar is the fastest path from "I'm looking at a
// box" to "it's in inventory" — it used to do nothing at all, so the only way
// in was the paperclip and a file dialog.
describe('MateSearchBar paste-to-attach', () => {
  function pasteInto(input: HTMLElement, data: Record<string, unknown>) {
    const e = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', { value: data });
    act(() => {
      input.dispatchEvent(e);
    });
    return e;
  }

  it('stages a pasted screenshot through the shared attach path', () => {
    const attachFile = vi.fn().mockResolvedValue(undefined);
    mockChat = baseChat({ ready: true, attachFile });
    render(<MateSearchBar />);

    const png = new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' });
    const e = pasteInto(screen.getByPlaceholderText(/ask argus/i), {
      files: [png],
      items: [],
      getData: () => '',
    });

    expect(attachFile).toHaveBeenCalledTimes(1);
    expect((attachFile.mock.calls[0]![0] as File).name).toBe('pasted-image.png');
    // The browser's own paste is suppressed only when we took the file.
    expect(e.defaultPrevented).toBe(true);
  });

  it('leaves a plain text paste alone', () => {
    const attachFile = vi.fn().mockResolvedValue(undefined);
    mockChat = baseChat({ ready: true, attachFile });
    render(<MateSearchBar />);

    const e = pasteInto(screen.getByPlaceholderText(/ask argus/i), {
      files: [],
      items: [],
      getData: (f: string) => (f === 'text/plain' ? '50 toothbrushes' : ''),
    });

    expect(attachFile).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MateConversation } from '../mate-conversation';
import { followUpHref, type StoredMessage, type UseMateChat } from '../use-mate-chat';

/** A chat hook stub — only the fields MateConversation reads. */
function makeChat(over: Partial<UseMateChat> = {}): UseMateChat {
  return {
    threads: [],
    activeId: 't-1',
    messages: [],
    draft: '',
    setDraft: vi.fn(),
    busy: false,
    loadingThread: false,
    ready: true,
    error: null,
    creditExhausted: false,
    activeTitle: 'Argus assistant',
    streaming: false,
    activity: null,
    attachment: null,
    attaching: false,
    stop: vi.fn(),
    openThread: vi.fn(),
    createThread: vi.fn(),
    send: vi.fn(),
    retry: vi.fn(),
    attachFile: vi.fn(),
    clearAttachment: vi.fn(),
    confirmProposal: vi.fn(),
    cancelProposal: vi.fn(),
    togglePin: vi.fn(),
    archiveThread: vi.fn(),
    ...over,
  };
}

function assistant(id: string, over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id,
    role: 'assistant',
    content: 'Storage is short 12 gloves.',
    payload: null,
    created_at: '2026-07-27T00:00:00Z',
    ...over,
  };
}

const MOVE_SUGGESTION = {
  kind: 'turn' as const,
  readSummary: [{ tool: 'rebalance-check', resultCount: 1 }],
  suggestions: [
    {
      label: 'Move 12 to Storage',
      prompt: 'Move 12 Nitrile Gloves from Pantry to Storage',
      tone: 'move' as const,
    },
  ],
};

describe('MateConversation — next-action chips', () => {
  it('never loads model-written markdown images while keeping ordinary links', () => {
    const { container } = render(
      <MateConversation
        chat={makeChat({
          messages: [
            assistant('m-image', {
              content:
                '![stock](https://outside.example/pixel?secret=stock) [Store](https://store.example/product)',
            }),
          ],
        })}
        showComposer={false}
      />,
    );
    expect(container.querySelector('img[src*="outside.example"]')).toBeNull();
    expect(screen.getByRole('link', { name: 'Store' }).getAttribute('href')).toBe(
      'https://store.example/product',
    );
  });

  it('offers the chip the engine derived, and sends its prompt on click', () => {
    const send = vi.fn();
    render(
      <MateConversation
        chat={makeChat({ messages: [assistant('m-1', { payload: MOVE_SUGGESTION })], send })}
        showComposer={false}
      />,
    );
    const chip = screen.getByRole('button', { name: 'Move 12 to Storage' });
    fireEvent.click(chip);
    expect(send).toHaveBeenCalledWith('Move 12 Nitrile Gloves from Pantry to Storage');
  });

  it('opens a typed product destination without sending another model turn', () => {
    const send = vi.fn();
    const openDestination = vi.fn();
    const destination = {
      kind: 'product' as const,
      path: '/requests' as const,
      mobile: { kind: 'native' as const, destination: { screen: 'requests' as const } },
    };
    render(
      <MateConversation
        chat={makeChat({
          messages: [
            assistant('m-1', {
              payload: {
                kind: 'turn',
                suggestions: [
                  { label: 'Open Supply requests', prompt: 'Open requests', destination },
                ],
              },
            }),
          ],
          openDestination,
          send,
        })}
        showComposer={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open Supply requests' }));
    expect(openDestination).toHaveBeenCalledWith(destination);
    expect(send).not.toHaveBeenCalled();
  });

  it('resolves only trusted product and item destinations', () => {
    expect(
      followUpHref({
        kind: 'product',
        path: '/inventory',
        mobile: { kind: 'native', destination: { screen: 'track', filter: 'inventory' } },
      }),
    ).toBe('/inventory');
    expect(followUpHref({ kind: 'item', itemId: '11111111-1111-4111-8111-111111111111' })).toBe(
      '/inventory/11111111-1111-4111-8111-111111111111',
    );
    expect(followUpHref({ kind: 'item', itemId: '../settings' })).toBeNull();
  });

  // Older turns describe a workspace state that has since moved on; a column of
  // stale offers is exactly the menu this product avoids.
  it('only offers chips on the newest reply', () => {
    render(
      <MateConversation
        chat={makeChat({
          messages: [
            assistant('m-1', { payload: MOVE_SUGGESTION }),
            assistant('m-2', { content: 'Anything else?' }),
          ],
        })}
        showComposer={false}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Move 12 to Storage' })).toBeNull();
  });

  // A staged card already IS the next action, complete with a Confirm button.
  it('stands down when a proposal card is staged', () => {
    render(
      <MateConversation
        chat={makeChat({
          messages: [
            assistant('m-1', {
              payload: {
                ...MOVE_SUGGESTION,
                proposal: {
                  tool: 'snooze-rec',
                  recId: 'r-1',
                  humanLabel: 'Bandages',
                  until: '2026-12-01T00:00:00Z',
                },
              },
            }),
          ],
        })}
        showComposer={false}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Move 12 to Storage' })).toBeNull();
  });

  it('renders nothing extra when the engine surfaced no action', () => {
    render(
      <MateConversation
        chat={makeChat({
          messages: [assistant('m-1', { payload: { kind: 'turn', readSummary: [] } })],
        })}
        showComposer={false}
      />,
    );
    expect(screen.queryByRole('button', { name: /move|order|par|savings/i })).toBeNull();
  });

  it('disables the chips while a turn is in flight', () => {
    render(
      <MateConversation
        chat={makeChat({
          messages: [assistant('m-1', { payload: MOVE_SUGGESTION })],
          busy: true,
        })}
        showComposer={false}
      />,
    );
    expect(screen.getByRole('button', { name: 'Move 12 to Storage' })).toBeDisabled();
  });
});

describe('MateConversation — credit-exhausted CTA', () => {
  it('offers an inline Add credit link (not Try again) when credit is exhausted', () => {
    render(
      <MateConversation
        chat={makeChat({
          error: 'Your AI credit for this month is used up.',
          creditExhausted: true,
          retry: undefined,
        })}
        showComposer={false}
      />,
    );
    const link = screen.getByRole('link', { name: /add credit/i });
    expect(link).toHaveAttribute('href', '/settings/ai-usage');
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });

  it('offers Try again (not Add credit) for an ordinary retryable error', () => {
    render(
      <MateConversation
        chat={makeChat({ error: 'Network error', creditExhausted: false, retry: vi.fn() })}
        showComposer={false}
      />,
    );
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /add credit/i })).toBeNull();
  });
});

describe('MateConversation — work trace', () => {
  it('names the reads that produced the answer, from the persisted summary', () => {
    render(
      <MateConversation
        chat={makeChat({ messages: [assistant('m-1', { payload: MOVE_SUGGESTION })] })}
        showComposer={false}
      />,
    );
    expect(screen.getByText('Worked out buy vs. move')).toBeInTheDocument();
  });

  it('shows no trace for a turn that read nothing', () => {
    render(
      <MateConversation chat={makeChat({ messages: [assistant('m-1')] })} showComposer={false} />,
    );
    expect(screen.queryByText(/^Searched|^Checked|^Worked out/)).toBeNull();
  });
});

describe('MateConversation — links in answers', () => {
  it('turns an absolute http(s) link into a vendor chip', () => {
    render(
      <MateConversation
        chat={makeChat({
          messages: [assistant('m-1', { content: 'Cheapest at [Acme](https://acme.com/gloves).' })],
        })}
        showComposer={false}
      />,
    );
    expect(screen.getByRole('link', { name: /acme/i })).toHaveAttribute(
      'href',
      'https://acme.com/gloves',
    );
  });

  // Model output is untrusted, and every href used to become a branded chip.
  // lib/buy/safe-url.ts is the app's one link allowlist: absolute http(s) only.
  it('renders a link the allowlist rejects as plain text, not a chip', () => {
    render(
      <MateConversation
        chat={makeChat({
          messages: [
            assistant('m-1', { content: 'See [Settings](/settings) or [email us](mailto:a@b.c).' }),
          ],
        })}
        showComposer={false}
      />,
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/See Settings or email us\./)).toBeInTheDocument();
  });
});

describe('MateConversation — failure recovery', () => {
  it('offers a retry when a turn failed', () => {
    const retry = vi.fn();
    render(
      <MateConversation
        chat={makeChat({ error: 'Argus is temporarily unavailable.', retry })}
        showComposer={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(retry).toHaveBeenCalled();
  });

  it('shows the message without a retry when there is nothing to replay', () => {
    render(
      <MateConversation
        chat={makeChat({ error: 'Could not load conversation', retry: undefined })}
        showComposer={false}
      />,
    );
    expect(screen.getByText('Could not load conversation')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
  });
});

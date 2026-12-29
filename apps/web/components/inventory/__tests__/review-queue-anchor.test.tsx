import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { PendingInferenceReview } from '@/lib/inventory/pending-inference';
import { AgentDetectionsPanel } from '../agent-detections-panel';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../detection-thumbnail', () => ({ DetectionThumbnail: () => <div>Thumbnail</div> }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));
Element.prototype.scrollIntoView = () => undefined;

/** A text-contract question, the queue's plainest card. */
function question(resultId: string): PendingInferenceReview {
  return {
    resultId,
    cameraId: 'camera-1',
    cameraLabel: 'Supply shelf',
    roomId: 'room-1',
    roomName: 'Supply room',
    capturedAt: new Date().toISOString(),
    thumbnailUrl: null,
    thumbnailPath: null,
    issues: [],
    activityNote: 'Someone took something from this shelf.',
    reviewContext: { contract: 'text-v1', itemName: null, quantity: 1, direction: 'remove' },
    deltas: [],
    localEvidence: null,
    unidentified: true,
    catalogStatus: null,
    cameraProduct: null,
    catalogChoiceId: null,
    catalogStampReason: null,
    receivedAt: null,
    sameProductPending: false,
    oneTapSettlesAt: null,
    countUnchecked: false,
  };
}

function rowOf(id: string) {
  return document.querySelector<HTMLElement>(`[aria-controls="camera-review-${id}"]`)!;
}

function queue(reviews = [question('first'), question('second')], page = 1) {
  return (
    <AgentDetectionsPanel
      reviews={reviews}
      items={[{ id: 'item-1', name: 'Soap', roomId: 'room-1', roomName: 'Supply room' }]}
      page={page}
      pageSize={10}
      total={12}
    />
  );
}

function renderQueue() {
  return render(queue());
}

beforeEach(() => window.history.replaceState(null, '', '/inventory/review'));

describe('a link to one card (PM-621)', () => {
  it('opens that card when it is on this page', () => {
    window.history.replaceState(null, '', '/inventory/review#camera-review-second');
    renderQueue();
    expect(rowOf('second')).toHaveAttribute('aria-expanded', 'true');
    expect(rowOf('first')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/not on this page/)).toBeNull();
  });

  it('opens no other card when the linked one is not on this page, and says so', () => {
    window.history.replaceState(null, '', '/inventory/review#camera-review-elsewhere');
    renderQueue();
    expect(rowOf('first')).toHaveAttribute('aria-expanded', 'false');
    expect(rowOf('second')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('status')).toHaveTextContent(
      'The change you opened is not on this page. It may already be answered.',
    );
  });

  it('still opens the first card when nothing was linked', () => {
    renderQueue();
    expect(rowOf('first')).toHaveAttribute('aria-expanded', 'true');
    expect(window.location.search).toBe('');
  });

  it('moves on to the next card once the linked card is answered', () => {
    window.history.replaceState(null, '', '/inventory/review#camera-review-second');
    const { rerender } = render(queue());
    expect(rowOf('second')).toHaveAttribute('aria-expanded', 'true');
    // The refresh after the answer keeps the hash; the answered card is gone.
    rerender(queue([question('first')]));
    expect(rowOf('first')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText(/not on this page/)).toBeNull();
  });

  it('keeps the page, not the linked reading, in the address', () => {
    window.history.replaceState(
      null,
      '',
      '/inventory/review?reading=second&camera=camera-1#camera-review-second',
    );
    render(queue(undefined, 3));
    expect(window.location.search).toBe('?camera=camera-1&reviewPage=3');
    expect(window.location.hash).toBe('#camera-review-second');
    expect(rowOf('second')).toHaveAttribute('aria-expanded', 'true');
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { AgentDetectionsPanel } from '../agent-detections-panel';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import {
  buildPendingInferenceReviews,
  type PendingInferenceReview,
  type ReviewDelta,
} from '@/lib/inventory/pending-inference';
import { buildSemanticResult, semanticResultIngestSchema } from '@/lib/agent/semantic-result';
import {
  CHECK_COUNT_BEFORE_CONFIRMING,
  NO_REVIEW_PICTURES,
  REMOVAL_EXCEEDS_STOCK,
  inferenceReviewGuidance,
} from '@/lib/review/guidance';

const refresh = vi.fn();
// The dismiss-all confirmation is exercised through this mock rather than the
// real Radix dialog; what matters here is that the request only fires after an
// explicit yes, and never after a no.
const confirm = vi.hoisted(() => vi.fn());
// Success reporting goes through a toast because router.refresh() unmounts the
// bar into the empty state — a local notice would never be read.
const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('../detection-thumbnail', () => ({ DetectionThumbnail: () => <div>Thumbnail</div> }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => confirm }));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: toastSuccess, error: toastError, warning: vi.fn(), info: vi.fn() }),
}));

// jsdom has no scrollIntoView; opening an earlier reading scrolls to its card.
Element.prototype.scrollIntoView = () => undefined;

const QUESTION_NOTE =
  'Someone took something from this shelf and the camera could not tell what it was.';

function delta(overrides: Partial<ReviewDelta> = {}): ReviewDelta {
  return {
    sourceIndex: 0,
    inventoryItemId: null,
    suggestedInventoryItemId: null,
    label: 'Water',
    signedQuantity: -3,
    confidence: 0.8,
    unitName: null,
    packaging: null,
    matchScore: null,
    ambiguous: false,
    needsItemChoice: true,
    directionConflict: false,
    ...overrides,
  };
}

/** A PM-449 text-contract question: no photo, a note, the zero sentinel only. */
function questionReview(overrides: Partial<PendingInferenceReview> = {}): PendingInferenceReview {
  return {
    resultId: 'result-1',
    cameraId: 'camera-1',
    cameraLabel: 'Supply shelf',
    roomId: 'room-1',
    roomName: 'Supply room',
    capturedAt: new Date().toISOString(),
    thumbnailUrl: null,
    thumbnailPath: null,
    issues: [],
    activityNote: QUESTION_NOTE,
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
    quantityEvidence: {
      kind: 'individual',
      packages_moved: 1,
      units_per_package: 1,
      label_text: '',
      before: null,
      after: null,
    },
    ...overrides,
  };
}

/** A parked camera proposal (auto-apply off / moved camera): one resolved delta. */
function suggestionReview(overrides: Partial<PendingInferenceReview> = {}): PendingInferenceReview {
  return questionReview({
    activityNote: null,
    reviewContext: null,
    thumbnailUrl: 'https://storage.example/sign/snapshots/org/o1/camera-1/1.jpg?token=t',
    thumbnailPath: 'org/o1/camera-1/1.jpg',
    deltas: [delta({ inventoryItemId: 'item-1', needsItemChoice: false, signedQuantity: -2 })],
    unidentified: false,
    ...overrides,
  });
}

const roomItems = [
  { id: 'item-1', name: 'Water', roomId: 'room-1', roomName: 'Supply room' },
  { id: 'item-2', name: 'Gauze', roomId: 'room-1', roomName: 'Supply room' },
  { id: 'item-3', name: 'Water', roomId: 'room-2', roomName: 'Kitchen' },
];

function renderPanel(
  reviews: PendingInferenceReview[],
  extra: Partial<Parameters<typeof AgentDetectionsPanel>[0]> = {},
) {
  return render(
    <AgentDetectionsPanel
      reviews={reviews}
      items={roomItems}
      page={1}
      pageSize={10}
      total={reviews.length}
      {...extra}
    />,
  );
}

function okOnce() {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  refresh.mockClear();
  toastSuccess.mockClear();
  confirm.mockReset();
  confirm.mockResolvedValue(true);
});

describe('<AgentDetectionsPanel> — the one question (PM-452)', () => {
  function uncheckedReading(quantity = -17): PendingInferenceReview {
    return questionReview({
      countUnchecked: true,
      quantityEvidence: null,
      activityNote: null,
      guidance: inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })!,
      reviewContext: {
        contract: 'semantic-v1',
        itemName: 'Camera water label',
        quantity: Math.abs(quantity),
        direction: quantity < 0 ? 'remove' : 'add',
      },
      deltas: [
        delta({
          label: 'Camera water label',
          suggestedInventoryItemId: 'item-1',
          sourceIndex: 4,
          signedQuantity: quantity,
          unitName: 'bottle',
          confidence: 0,
        }),
      ],
    });
  }

  it.each([-17, 17])(
    'asks for an unchecked count instead of offering the guessed %s',
    async (guess) => {
      const fetchMock = okOnce();
      renderPanel([uncheckedReading(guess)], {
        items: [{ ...roomItems[0]!, unit: 'bottle', quantityOnHand: 20 }],
      });
      const verb = guess < 0 ? 'taken' : 'put back';
      expect(screen.getByText('How many?')).toBeInTheDocument();
      expect(
        screen.getByText(
          `The camera saw Camera water label ${verb} but could not count them. Check the shelf and set how many before you confirm.`,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText('17 × Water')).not.toBeInTheDocument();
      expect(screen.queryByText(/Stock:/)).not.toBeInTheDocument();
      const count = screen.getByRole('spinbutton', { name: `How many bottles were ${verb}?` });
      expect(count).toHaveValue(null);
      // No one-tap: the confirm waits for a count the person typed.
      expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
      for (const value of ['0', '-2', '1.5', String(MAX_INFERENCE_DELTA_QUANTITY + 1)]) {
        fireEvent.change(count, { target: { value } });
        expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
      }
      fireEvent.change(count, { target: { value: '2' } });
      expect(screen.getByText('2 × Water')).toBeInTheDocument();
      expect(screen.getByText(`Stock: 20 → ${guess < 0 ? 18 : 22}`)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
        action: 'approve_items',
        items: [{ source_index: 4, inventory_item_id: 'item-1', quantity: guess < 0 ? -2 : 2 }],
      });
    },
  );

  it.each([
    ['each', -17, 'taken'],
    ['ea', 17, 'put back'],
    ['pieces', -17, 'taken'],
  ] as const)('asks for the item rather than the one-to-one unit %s', (unit, guess, verb) => {
    renderPanel([uncheckedReading(guess)], {
      items: [{ ...roomItems[0]!, unit, quantityOnHand: 20 }],
    });
    expect(screen.getByRole('spinbutton', { name: `How many Water were ${verb}?` })).toHaveValue(
      null,
    );
    expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
  });

  it('keeps the unchecked count empty when picking an item or correcting details', () => {
    renderPanel([uncheckedReading()]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: 'item-2' },
    });
    expect(screen.getByRole('spinbutton', { name: /How many Gauze were taken/ })).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
    expect(screen.queryByText(/Camera saw: 17/)).not.toBeInTheDocument();
  });

  it('switches an unchecked suggestion to another item through Edit details before confirming', async () => {
    const fetchMock = okOnce();
    renderPanel([uncheckedReading()]);
    // The room's items sit behind Edit details; the card itself offers only
    // the suggested item, and that only once a count is typed.
    expect(screen.queryByRole('button', { name: 'Gauze' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: 'item-2' },
    });

    const count = screen.getByRole('spinbutton', { name: 'How many Gauze were taken' });
    expect(count).toHaveValue(null);
    // The suggestion's own confirm is gone while editing: one confirm, and it waits.
    expect(screen.getAllByRole('button', { name: 'Confirm change' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
    fireEvent.change(count, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 4, inventory_item_id: 'item-2', quantity: -2 }],
    });
  });

  it('carries a typed unchecked count into Edit details and confirms that count', async () => {
    const fetchMock = okOnce();
    renderPanel([uncheckedReading()], {
      items: [{ ...roomItems[0]!, unit: 'bottle', quantityOnHand: 20 }, roomItems[1]!],
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'How many bottles were taken?' }), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));

    // The person's number, never the camera's unchecked 17.
    expect(
      screen.getByRole('spinbutton', { name: 'How many bottles of Water were taken' }),
    ).toHaveValue(3);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 4, inventory_item_id: 'item-1', quantity: -3 }],
    });
  });

  it('puts the empty unchecked count back when Edit details is cancelled', () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    renderPanel([uncheckedReading()], {
      items: [{ ...roomItems[0]!, unit: 'bottle', quantityOnHand: 20 }, roomItems[1]!],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    const editCount = screen.getByRole('spinbutton', {
      name: 'How many bottles of Water were taken',
    });
    expect(editCount).toHaveFocus();
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: 'item-2' },
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'How many Gauze were taken' }), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // The 2 was typed for Gauze: it must not come back as a count of Water bottles.
    expect(screen.getByRole('spinbutton', { name: 'How many bottles were taken?' })).toHaveValue(
      null,
    );
    expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
    expect(screen.queryByText('2 × Water')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit details' })).toHaveFocus();
    // Reopening starts from the suggested item again, not the abandoned pick.
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    expect(screen.getByRole('combobox', { name: 'Item' })).toHaveValue('item-1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks once when the unchecked camera label exactly names the suggested room item', () => {
    const review = uncheckedReading();
    renderPanel([
      {
        ...review,
        reviewContext: { ...review.reviewContext!, itemName: 'Water' },
        deltas: review.deltas.map((entry) => ({ ...entry, label: 'Water' })),
      },
    ]);
    const counts = screen.getAllByRole('spinbutton');
    expect(counts).toHaveLength(1);
    expect(counts[0]).toHaveValue(null);
    fireEvent.change(counts[0]!, { target: { value: String(MAX_INFERENCE_DELTA_QUANTITY) } });
    expect(screen.getByRole('button', { name: 'Confirm change' })).toBeEnabled();
  });

  it('keeps setup guidance ahead of the unchecked-count prompt', () => {
    renderPanel([
      {
        ...uncheckedReading(),
        guidance: inferenceReviewGuidance({ review_reason: 'semantic_evidence_invalid' })!,
        issues: ['Check camera setup.'],
      },
    ]);
    expect(screen.getByText('Needs a setup or stock check')).toBeInTheDocument();
    expect(screen.queryByText('How many?')).not.toBeInTheDocument();
    expect(screen.queryByText(/but could not count them/)).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
  });

  it('shows recorded and proposed counts with the measured shelf transition before confirming', () => {
    renderPanel(
      [
        suggestionReview({
          quantityEvidence: {
            kind: 'individual',
            packages_moved: 1,
            units_per_package: 1,
            label_text: '',
            before: 1,
            after: 0,
          },
          catalogChoiceId: 'item-1',
          deltas: [
            delta({ inventoryItemId: 'item-1', needsItemChoice: false, signedQuantity: -1 }),
          ],
        }),
      ],
      { items: [{ ...roomItems[0]!, quantityOnHand: 1 }] },
    );
    expect(screen.getByText('Stock: 1 → 0')).toBeInTheDocument();
    expect(screen.getByText('Camera saw: 1 before, 0 after')).toBeInTheDocument();
  });

  it('says when the shelf count is not the room’s and still confirms the take in one tap', async () => {
    // The camera counts only the watched shelf; the room holds more. A person's
    // confirm applies the take to the room's count (20261018190000).
    const fetchMock = okOnce();
    renderPanel(
      [
        suggestionReview({
          quantityEvidence: {
            kind: 'individual',
            packages_moved: 1,
            units_per_package: 1,
            label_text: '',
            before: 4,
            after: 3,
          },
          catalogChoiceId: 'item-1',
          deltas: [
            delta({ inventoryItemId: 'item-1', needsItemChoice: false, signedQuantity: -1 }),
          ],
        }),
      ],
      { items: [{ ...roomItems[0]!, quantityOnHand: 10 }] },
    );
    expect(
      screen.getByText('The camera counted 4 on the shelf before this; Supply room’s count is 10.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Stock: 10 → 9')).toBeInTheDocument();
    expect(screen.queryByText(/Camera saw: 4 before/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^confirm change$/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: 'item-1', quantity: -1 }],
    });
  });

  it('explains a changed count without claiming it includes this reading, and links to count it', () => {
    renderPanel([
      suggestionReview({
        holds: [{ inventoryItemId: 'item-1', kind: 'superseded', blockingResultId: null }],
      }),
    ]);
    expect(
      screen.getByText(
        'Water’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count Water now.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Changed since')).toBeInTheDocument();
    const count = screen.getByRole('link', { name: 'Open Water to count it' });
    expect(count).toHaveAttribute('href', '/inventory/item-1');
    expect(count).toHaveAttribute('title', 'Open Water to count it');
    expect(screen.queryByRole('button', { name: /^confirm change$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nothing changed' })).toHaveClass('is-primary');
  });

  it('leads a held reading to the earlier one instead of a confirm that would be refused', () => {
    renderPanel([
      suggestionReview({
        resultId: 'earlier',
        capturedAt: '2026-10-18T10:00:00.000Z',
        deltas: [delta({ inventoryItemId: 'item-2', needsItemChoice: false, signedQuantity: -1 })],
      }),
      suggestionReview({
        resultId: 'later',
        capturedAt: '2026-10-18T10:05:00.000Z',
        holds: [
          {
            inventoryItemId: 'item-1',
            kind: 'earlier_waiting',
            blockingResultId: 'earlier',
            blockingPage: 1,
          },
        ],
      }),
    ]);
    const row = (id: string) =>
      document.querySelector<HTMLElement>(`[aria-controls="camera-review-${id}"]`)!;
    // The oldest reading opens first; open the held one from the list.
    expect(row('earlier')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(row('later'));
    expect(
      screen.getByText('An earlier reading of Water is waiting. Answer that one first.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Answer the earlier one first')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^confirm change$/i })).not.toBeInTheDocument();

    const open = screen.getByRole('link', { name: 'Open the earlier reading' });
    expect(open).toHaveClass('is-primary');
    expect(screen.getByRole('button', { name: 'Nothing changed' })).not.toHaveClass('is-primary');
    expect(open).toHaveAttribute('href', '/inventory/review?reviewPage=1#camera-review-earlier');
    fireEvent.click(open);
    expect(row('earlier')).toHaveAttribute('aria-expanded', 'true');
    expect(row('later')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /^confirm change$/i })).toBeInTheDocument();
  });

  it.each([
    ['after picking a card from the list', false],
    ['after closing the picked card', true],
  ] as const)(
    'opens the earlier reading after moving to its page, even %s',
    (_label, closeFirst) => {
      const row = (id: string) =>
        document.querySelector<HTMLElement>(`[aria-controls="camera-review-${id}"]`)!;
      const held = suggestionReview({
        resultId: 'held',
        holds: [
          {
            inventoryItemId: 'item-1',
            kind: 'earlier_waiting',
            blockingResultId: 'blocker',
            blockingPage: 1,
          },
        ],
      });
      const { rerender } = renderPanel([suggestionReview({ resultId: 'first-on-2' }), held], {
        page: 2,
        total: 12,
      });
      // A card other than the first opens only from its row, which stores a selection.
      fireEvent.click(row('held'));
      const open = screen.getByRole('link', { name: 'Open the earlier reading' });
      expect(open).toHaveAttribute('href', '/inventory/review?reviewPage=1#camera-review-blocker');
      if (closeFirst) {
        // Closing stores "nothing open", which also used to outlive the page change.
        fireEvent.click(row('held'));
        expect(row('held')).toHaveAttribute('aria-expanded', 'false');
      } else {
        fireEvent.click(open);
      }

      // Next keeps the page's component state across a ?reviewPage= soft navigation.
      window.history.pushState(null, '', '/inventory/review?reviewPage=1#camera-review-blocker');
      rerender(
        <AgentDetectionsPanel
          reviews={[
            suggestionReview({ resultId: 'first-on-1' }),
            suggestionReview({ resultId: 'blocker' }),
          ]}
          items={roomItems}
          page={1}
          pageSize={10}
          total={12}
        />,
      );

      expect(row('blocker')).toHaveAttribute('aria-expanded', 'true');
      expect(row('first-on-1')).toHaveAttribute('aria-expanded', 'false');
      expect(document.getElementById('camera-review-blocker')).not.toBeNull();
    },
  );

  it('leads to the page the earlier reading is on, and offers no link when the queue lacks it', () => {
    const { unmount } = renderPanel(
      [
        suggestionReview({
          holds: [
            {
              inventoryItemId: 'item-1',
              kind: 'earlier_waiting',
              blockingResultId: 'on-page-2',
              blockingPage: 2,
            },
          ],
        }),
      ],
      { page: 3, total: 25, cameraId: 'camera-1' },
    );
    const open = screen.getByRole('link', { name: 'Open the earlier reading' });
    expect(open).toHaveAttribute(
      'href',
      '/inventory/review?reviewPage=2&camera=camera-1#camera-review-on-page-2',
    );
    unmount();

    // Still being read, or held in another camera's queue: no page to go to.
    renderPanel([
      suggestionReview({
        holds: [
          {
            inventoryItemId: 'item-1',
            kind: 'earlier_waiting',
            blockingResultId: 'not-queued',
            blockingPage: null,
          },
        ],
      }),
    ]);
    expect(
      screen.getByText('An earlier reading of Water is waiting. Answer that one first.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Open the earlier reading' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^confirm change$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Show every camera' })).not.toBeInTheDocument();
  });

  it.each([null, undefined])(
    'offers every camera without guessing a blocker page when the filtered queue has page %s',
    (blockingPage) => {
      renderPanel(
        [
          suggestionReview({
            holds: [
              {
                inventoryItemId: 'item-1',
                kind: 'earlier_waiting',
                blockingResultId: 'not-queued',
                blockingPage,
              },
            ],
          }),
        ],
        { cameraId: 'camera-1' },
      );
      expect(
        screen.queryByRole('link', { name: 'Open the earlier reading' }),
      ).not.toBeInTheDocument();
      const everyCamera = screen.getByRole('link', { name: 'Show every camera' });
      expect(everyCamera).toHaveAttribute('href', '/inventory/review?reviewPage=1');
      expect(everyCamera).not.toHaveClass('is-primary');
      expect(screen.getByRole('button', { name: 'Nothing changed' })).not.toHaveClass('is-primary');
    },
  );

  it('holds only the picked item, while another answer remains confirmable', () => {
    renderPanel([
      questionReview({
        catalogChoiceId: 'item-2',
        catalogStatus: 'matched',
        holds: [{ inventoryItemId: 'item-2', kind: 'superseded', blockingResultId: null }],
      }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Gauze' }));
    expect(
      screen.getByText(
        'Gauze’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count Gauze now.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Gauze to count it' })).toHaveAttribute(
      'href',
      '/inventory/item-2',
    );
    expect(screen.getByRole('button', { name: /gauze taken — confirm/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Water' }));
    expect(screen.getByRole('button', { name: /water taken — confirm/i })).toBeEnabled();
    expect(screen.queryByRole('link', { name: 'Open Gauze to count it' })).not.toBeInTheDocument();
  });
  it('shows a setup block and its action without offering a guessed count', () => {
    const guidance = inferenceReviewGuidance({ review_reason: 'multiple_camera_coverage' })!;
    renderPanel([questionReview({ guidance, issues: [guidance.message] })]);
    expect(screen.getByRole('link', { name: 'Check camera setup' })).toHaveAttribute(
      'href',
      '/camera',
    );
    expect(screen.queryByRole('list', { name: /items in supply room/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /confirm|yes.*right/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss observation' })).toBeInTheDocument();
  });
  it('asks what was taken and offers only that room’s items as answers', () => {
    renderPanel([questionReview()]);
    expect(screen.getByText(QUESTION_NOTE)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: /items in supply room/i });
    expect(within(list).getByRole('button', { name: 'Water' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Gauze' })).toBeInTheDocument();
    // Kitchen's Water (another room) must never be offered as an answer.
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('link', { name: /add it to supply room/i })).toHaveAttribute(
      'href',
      expect.stringContaining('reviewRoom=room-1'),
    );
  });

  it('answers in a couple of taps: item → how many → confirm, as a reviewer statement', async () => {
    const fetchMock = okOnce();
    renderPanel([questionReview()]);

    fireEvent.click(screen.getByRole('button', { name: 'Gauze' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /how many gauze/i }), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: /2 gauze taken — confirm/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/inference-results/result-1/review');
    expect(JSON.parse(init!.body as string)).toEqual({
      action: 'approve_items',
      // A named answer is a fresh reviewer statement — never an edit of the
      // camera's zero sentinel, which the database refuses to approve.
      items: [{ source_index: null, inventory_item_id: 'item-2', quantity: -2 }],
    });
  });

  it('a named camera hint with an unknown direction lists the item first, then asks which way', async () => {
    const fetchMock = okOnce();
    renderPanel([
      questionReview({
        activityNote: 'The camera recognized Water but could not tell which way it moved.',
        reviewContext: { contract: 'text-v1', itemName: 'Water', quantity: 1, direction: null },
      }),
    ]);

    expect(screen.getByText(/could not tell which way it moved/i)).toBeInTheDocument();
    // The label names a room item, but only the gate may pick one: the person does.
    expect(screen.queryByRole('button', { name: /water .* confirm/i })).not.toBeInTheDocument();
    const [first] = within(
      screen.getByRole('list', { name: /items in supply room/i }),
    ).getAllByRole('button');
    expect(first).toHaveAccessibleName('Water');
    fireEvent.click(first!);
    fireEvent.click(screen.getByRole('button', { name: /put back on shelf/i }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /1 water put back — confirm/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: 'item-1', quantity: 1 }],
    });
  });

  it('a look-based description in the note never picks the room item it names', () => {
    // Helper 0.3.23: an unreadable label is described in the note, never in
    // review.item_name, so "Water" here must not become a one-tap Water answer.
    const fetchMock = okOnce();
    renderPanel([
      questionReview({
        activityNote:
          'The label could not be read; it looked like: Water. Inventory was not changed.',
        reviewContext: { contract: 'text-v1', itemName: null, quantity: 1, direction: 'add' },
      }),
    ]);

    expect(screen.getByText(/it looked like: Water/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Water' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gauze' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /water put back — confirm/i }),
    ).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('unknown item + known put-back direction never offers a decrement', async () => {
    const fetchMock = okOnce();
    renderPanel([
      questionReview({
        activityNote: 'Someone put something back on this shelf.',
        reviewContext: { contract: 'text-v1', itemName: null, quantity: 1, direction: 'add' },
      }),
    ]);

    expect(screen.queryByRole('button', { name: /taken from shelf/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Gauze' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('spinbutton', { name: /how many gauze were put back/i }), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: /2 gauze put back — confirm/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: 'item-2', quantity: 2 }],
    });
  });

  it('both unknown requires explicit item and direction before a count can change', async () => {
    const fetchMock = okOnce();
    renderPanel([
      questionReview({
        reviewContext: { contract: 'text-v1', itemName: null, quantity: 1, direction: null },
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Gauze' }));
    expect(screen.queryByRole('spinbutton', { name: /how many gauze/i })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /taken from shelf/i }));
    fireEvent.click(screen.getByRole('button', { name: /1 gauze taken — confirm/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: 'item-2', quantity: -1 }],
    });
  });

  it('asks for a shelf check when no review pictures are available', () => {
    renderPanel([questionReview()]);
    expect(screen.queryByText('Thumbnail')).not.toBeInTheDocument();
    expect(screen.queryByText(/camera evidence/i)).not.toBeInTheDocument();
    expect(screen.getByText(NO_REVIEW_PICTURES)).toBeInTheDocument();
  });

  it('a legacy row keeps its photo next to the question', () => {
    renderPanel([
      questionReview({
        thumbnailUrl: 'https://storage.example/sign/x.jpg',
        thumbnailPath: 'org/o1/camera-1/x.jpg',
      }),
    ]);
    expect(screen.getByText('Thumbnail')).toBeInTheDocument();
    expect(screen.getByText(/camera evidence/i)).toBeInTheDocument();
    expect(screen.queryByText(/check the shelf before confirming/i)).not.toBeInTheDocument();
    // Both classes, not one run-together name: `.has-evidence` lays the photo
    // beside the question, and the base class frames them.
    const detail = screen.getByText('Thumbnail').closest('.inv-camera-review-unclear-detail');
    expect(detail).not.toBeNull();
    expect(detail).toHaveClass('inv-camera-review-unclear-detail', 'has-evidence');
  });

  it('keeps the facility-computer evidence button where Desktop cannot read pictures', () => {
    renderPanel([
      questionReview({ localEvidence: { agentId: 'agent-1', requestId: 'request-1', pairs: 1 } }),
    ]);
    expect(screen.queryByText(/no review pictures are available/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Before and after evidence')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View before & after (1 spot)' })).toBeEnabled();
    expect(screen.queryByText(/Update ProcureMate Desktop/)).not.toBeInTheDocument();
  });

  it('shows saved pictures inline, without the viewer button, in a Desktop with the bridge', async () => {
    const jpeg = 'data:image/jpeg;base64,/9j/2Q==';
    const getCameraEvidence = vi.fn(() =>
      Promise.resolve({ state: 'ready' as const, pairs: 1, before: jpeg, after: jpeg }),
    );
    window.electronAPI = { getCameraEvidence } as unknown as NonNullable<Window['electronAPI']>;
    try {
      renderPanel([
        questionReview({ localEvidence: { agentId: 'agent-1', requestId: 'request-1', pairs: 1 } }),
      ]);
      expect(await screen.findByAltText('Before the camera event, saved view 1')).toHaveAttribute(
        'src',
        jpeg,
      );
      expect(getCameraEvidence).toHaveBeenCalledWith('agent-1', 'request-1', 0);
      expect(
        screen.queryByRole('button', { name: /view before & after/i }),
      ).not.toBeInTheDocument();
    } finally {
      delete window.electronAPI;
    }
  });

  it('"Nothing changed" stays separate from confirmation and rejects without applying', async () => {
    const fetchMock = okOnce();
    renderPanel([questionReview()]);

    const nothing = screen.getByRole('button', { name: 'Nothing changed' });
    expect(nothing.className).toContain('is-ghost');
    fireEvent.click(nothing);

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'reject',
    });
  });

  it('searches the room when it holds more than a handful of items', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      id: `item-${index}`,
      name: `Supply ${index}`,
      roomId: 'room-1',
      roomName: 'Supply room',
    }));
    render(
      <AgentDetectionsPanel
        reviews={[questionReview()]}
        items={many}
        page={1}
        pageSize={10}
        total={1}
      />,
    );
    fireEvent.change(screen.getByRole('searchbox', { name: /search items/i }), {
      target: { value: 'Supply 11' },
    });
    const list = screen.getByRole('list', { name: /items in supply room/i });
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(within(list).getByRole('button', { name: 'Supply 11' })).toBeInTheDocument();
    expect(screen.queryByText(/more — keep typing/)).not.toBeInTheDocument();
  });
});

describe('<AgentDetectionsPanel> — the camera’s own proposal', () => {
  it.each([
    {
      original: 'remove',
      button: 'Put back on shelf',
      verb: 'put back',
      signed: 2,
    },
    { original: 'add', button: 'Taken from shelf', verb: 'taken', signed: -2 },
  ] as const)(
    'lets a reviewer correct a known $original direction',
    async ({ original, button, signed }) => {
      const fetchMock = okOnce();
      renderPanel([
        questionReview({
          activityNote: null,
          reviewContext: {
            contract: 'semantic-v1',
            itemName: 'Water',
            quantity: 2,
            direction: original,
          },
          deltas: [
            delta({ inventoryItemId: 'item-1', signedQuantity: original === 'add' ? 2 : -2 }),
          ],
        }),
      ]);

      expect(screen.queryByRole('button', { name: 'Gauze' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: button })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /^confirm change$/i })).toBeInTheDocument();
      fireEvent.change(screen.getByRole('combobox', { name: 'Movement' }), {
        target: { value: signed > 0 ? 'add' : 'remove' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));

      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
        action: 'approve_items',
        items: [{ source_index: null, inventory_item_id: 'item-1', quantity: signed }],
      });
    },
  );

  it.each([
    { direction: 'remove', toggles: false },
    { direction: 'add', toggles: false },
    { direction: null, toggles: true },
  ] as const)(
    'asks taken or put back up front only when the direction is unknown ($direction)',
    ({ direction, toggles }) => {
      // No suggestion: the answer form is open before Edit details.
      renderPanel([
        questionReview({
          activityNote: null,
          unidentified: false,
          reviewContext: { contract: 'text-v1', itemName: 'Gauze', quantity: 2, direction },
        }),
      ]);
      expect(screen.getByText('Camera recognized Gauze.')).toBeInTheDocument();
      for (const name of ['Taken from shelf', 'Put back on shelf']) {
        if (toggles) expect(screen.getByRole('button', { name })).toBeInTheDocument();
        else expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
      }
    },
  );

  it('shows the unit beside the count and beside Confirm change while editing', () => {
    renderPanel(
      [
        suggestionReview({
          deltas: [
            delta({
              inventoryItemId: 'item-1',
              needsItemChoice: false,
              signedQuantity: -2,
              unitName: 'case',
            }),
          ],
        }),
      ],
      { items: [{ ...roomItems[0]!, unit: 'case', quantityOnHand: 30 }, roomItems[1]!] },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    const count = screen.getByRole('spinbutton', { name: 'How many cases of Water were taken' });
    fireEvent.change(count, { target: { value: '12' } });

    // Visible text, not labels: twelve loose bottles must not pass for twelve cases.
    expect(screen.getByText('cases', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('12 cases of Water taken')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm change' })).toHaveAccessibleDescription(
      '12 cases of Water taken',
    );
    expect(screen.getByText(CHECK_COUNT_BEFORE_CONFIRMING)).toBeInTheDocument();
    fireEvent.change(count, { target: { value: '1' } });
    expect(screen.getByText('case', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('1 case of Water taken')).toBeInTheDocument();
    fireEvent.change(count, { target: { value: '' } });
    expect(screen.getByText('Enter how many cases were taken')).toBeInTheDocument();
  });

  it('keeps focus on the position when the stepper reaches either end', () => {
    renderPanel([suggestionReview({ resultId: 'r-1' }), suggestionReview({ resultId: 'r-2' })]);
    const next = screen.getByRole('button', { name: 'Next change' });
    next.focus();
    fireEvent.click(next);
    expect(next).toBeDisabled();
    expect(screen.getByText('Change 2 of 2 on this page')).toHaveFocus();
    const previous = screen.getByRole('button', { name: 'Previous change' });
    previous.focus();
    fireEvent.click(previous);
    expect(previous).toBeDisabled();
    expect(screen.getByText('Change 1 of 2 on this page')).toHaveFocus();
  });

  it('lets a reviewer replace an exactly matched product and correct its quantity', async () => {
    const fetchMock = okOnce();
    renderPanel([
      questionReview({
        activityNote: null,
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Water',
          quantity: 2,
          direction: 'remove',
        },
        deltas: [delta({ inventoryItemId: 'item-1', signedQuantity: -2 })],
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    const choices = screen.getByRole('combobox', { name: 'Item' });
    expect(within(choices).getAllByRole('option')).toHaveLength(3);
    fireEvent.change(choices, { target: { value: 'item-2' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /how many gauze/i }), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: 'item-2', quantity: -3 }],
    });
  });

  it('keeps the direction and item of an older added proposal when correcting quantity', async () => {
    const fetchMock = okOnce();
    renderPanel([
      suggestionReview({
        deltas: [delta({ inventoryItemId: 'item-1', signedQuantity: 2 })],
      }),
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    expect(screen.getByRole('combobox', { name: 'Movement' })).toHaveValue('add');
    fireEvent.change(screen.getByRole('spinbutton', { name: /how many water were put back/i }), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: 'item-1', quantity: 3 }],
    });
  });

  it('confirms a held proposal in one tap, preserving its source index and sign', async () => {
    const fetchMock = okOnce();
    renderPanel([suggestionReview()]);

    expect(screen.getByText(/2 × water/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^confirm change$/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: 'item-1', quantity: -2 }],
    });
  });

  it('asks for the shelf and the package count right before the one-tap confirm (PM-601)', () => {
    renderPanel([suggestionReview()]);

    const confirmButton = screen.getByRole('button', { name: /^confirm change$/i });
    const box = confirmButton.closest('.inv-camera-review-suggestion');
    expect(box).not.toBeNull();
    const sentence = within(box as HTMLElement).getByText(CHECK_COUNT_BEFORE_CONFIRMING);
    // DOCUMENT_POSITION_FOLLOWING: the button comes after the sentence.
    expect(
      sentence.compareDocumentPosition(confirmButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByText(CHECK_COUNT_BEFORE_CONFIRMING)).toHaveLength(1);
  });

  it('shows the count sentence once beside a reading waiting for a person', () => {
    const guidance = inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })!;
    renderPanel([
      questionReview({
        activityNote: null,
        guidance,
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Acme Rice',
          quantity: 2,
          direction: 'remove',
        },
        deltas: [
          delta({
            label: 'Acme Rice',
            suggestedInventoryItemId: 'item-1',
            confidence: 0,
            signedQuantity: -2,
          }),
        ],
      }),
    ]);
    expect(screen.getByText(guidance.message)).toBeInTheDocument();
    expect(screen.getAllByText(CHECK_COUNT_BEFORE_CONFIRMING)).toHaveLength(1);
  });

  it('keeps a question card on its own note, with no count sentence and no one-tap confirm', () => {
    renderPanel([questionReview()]);
    expect(screen.getByText(QUESTION_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(CHECK_COUNT_BEFORE_CONFIRMING)).not.toBeInTheDocument();
  });

  it('still lets the person answer with a different item, superseding the guess', async () => {
    const fetchMock = okOnce();
    renderPanel([suggestionReview()]);

    // The camera's count stays, as on the phone: picking another item answers
    // WHICH item, not how many.
    expect(screen.queryByRole('button', { name: 'Gauze' })).not.toBeInTheDocument();
    expect(screen.queryByText('Or pick what actually happened:')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: 'item-2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: 'item-2', quantity: -2 }],
    });
  });

  it('confirms a camera reading waiting for a person without inventing a confidence', async () => {
    // The semantic gate parks an identified reading with no accepted policy as
    // one proposal at source index 0 suggesting the room's matched item. The
    // reading carries no confidence, so none is shown.
    const fetchMock = okOnce();
    const guidance = inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })!;
    renderPanel([
      questionReview({
        activityNote: null,
        guidance,
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Acme Rice',
          quantity: 2,
          direction: 'remove',
        },
        deltas: [
          delta({
            label: 'Acme Rice',
            suggestedInventoryItemId: 'item-1',
            confidence: 0,
            signedQuantity: -2,
          }),
        ],
      }),
    ]);

    expect(screen.getByText(guidance.message)).toBeInTheDocument();
    expect(screen.getByText(/2 × water/i)).toBeInTheDocument();
    expect(screen.getByText('Camera read: Acme Rice')).toBeInTheDocument();
    expect(screen.queryByText(/% sure/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nothing changed' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^confirm change$/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: 'item-1', quantity: -2 }],
    });
  });

  it('asks a person to name the item when a camera reading waiting for them suggests none', async () => {
    // An unmatched label, another counting unit or a take beyond the count:
    // the reading still waits for a person rather than for a stock check.
    const fetchMock = okOnce();
    const guidance = inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })!;
    renderPanel([
      questionReview({
        activityNote: null,
        guidance,
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Nitrile Gloves',
          quantity: 1,
          direction: 'remove',
        },
        deltas: [delta({ label: 'Nitrile Gloves', confidence: 0, signedQuantity: -1 })],
      }),
    ]);

    expect(screen.queryByRole('button', { name: /^confirm change$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nothing changed' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Gauze' }));
    fireEvent.click(screen.getByRole('button', { name: /1 gauze taken — confirm/i }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // The answer names the item for the camera's own reading, so it keeps that
    // reading's source index and the database learns the label (D23).
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: 'item-2', quantity: -1 }],
    });
  });

  it('collapses to the plain question when the proposal has no catalog candidate', () => {
    renderPanel([
      suggestionReview({
        activityNote: null,
        deltas: [delta({ inventoryItemId: null, suggestedInventoryItemId: null })],
      }),
    ]);
    expect(screen.queryByRole('button', { name: /^confirm change$/i })).not.toBeInTheDocument();
    expect(screen.getAllByText(/what was taken\?/i).length).toBeGreaterThan(0);
  });

  it('collapses legacy multi-change rows to the plain question instead of growing an editor', () => {
    renderPanel([
      suggestionReview({
        deltas: [
          delta({ inventoryItemId: 'item-1', needsItemChoice: false }),
          delta({ sourceIndex: 1, label: 'Gauze', signedQuantity: -1 }),
        ],
      }),
    ]);
    expect(screen.queryByRole('button', { name: /^confirm change$/i })).not.toBeInTheDocument();
    expect(screen.getAllByText(/what was taken\?/i).length).toBeGreaterThan(0);
  });

  it('offers only dismissal when the capture room is gone', () => {
    renderPanel([
      questionReview({
        roomId: null,
        roomName: null,
        issues: ['The room captured with this detection is no longer available.'],
      }),
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent(/no longer available/i);
    expect(screen.queryByRole('list', { name: /items in/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nothing changed' })).toBeInTheDocument();
  });
});

describe('<AgentDetectionsPanel> — a camera reading the gate left without a suggestion', () => {
  const guidance = inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })!;

  /** What the gate parks when units differ, the count is out of range or the
   *  product is ambiguous: the reading keeps its label, count and package, and
   *  carries no item id the person could confirm. */
  function unsuggestedReading(label: string, overrides: Partial<ReviewDelta> = {}) {
    return questionReview({
      activityNote: null,
      guidance,
      reviewContext: { contract: 'semantic-v1', itemName: label, quantity: 3, direction: 'remove' },
      deltas: [delta({ label, confidence: 0, signedQuantity: -3, unitName: 'bag', ...overrides })],
    });
  }

  it('needs an explicit pick even when an item is named exactly like the camera’s label', () => {
    renderPanel([unsuggestedReading('Water')]);

    expect(screen.getByText('Pick the item')).toBeInTheDocument();
    expect(screen.queryByText('Confirm one change')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /confirm|yes.*right/i })).not.toBeInTheDocument();
    const list = screen.getByRole('list', { name: /items in supply room/i });
    expect(within(list).getAllByRole('button')).toHaveLength(2);

    fireEvent.click(within(list).getByRole('button', { name: 'Water' }));
    expect(screen.getByRole('button', { name: '3 Water taken — confirm' })).toBeInTheDocument();
  });

  it('shows what the camera saw and keeps its count when an item is picked', async () => {
    const fetchMock = okOnce();
    renderPanel([unsuggestedReading('Acme Rice Brown 1 kg')]);

    expect(screen.getByText('Camera saw: 3 bags taken')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Gauze' }));
    expect(screen.getByRole('spinbutton', { name: /how many gauze were taken/i })).toHaveValue(3);
    const confirmButton = screen.getByRole('button', { name: '3 Gauze taken — confirm' });
    const box = confirmButton.closest('.inv-camera-review-answer-confirm');
    expect(within(box as HTMLElement).getByText(CHECK_COUNT_BEFORE_CONFIRMING)).toBeInTheDocument();

    fireEvent.click(confirmButton);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toMatchObject({
      action: 'approve_items',
      items: [{ inventory_item_id: 'item-2', quantity: -3 }],
    });
  });

  const COOL_MINT = {
    brand: 'Listerine',
    name: 'Cool Mint',
    variant: '',
    size: '',
    packageType: 'bottle',
  };

  function notOnListReading(overrides: Partial<PendingInferenceReview> = {}) {
    return {
      ...unsuggestedReading('Listerine Cool Mint', { signedQuantity: -1, unitName: 'bottle' }),
      resultId: 'result-add',
      catalogStatus: 'not_on_list' as const,
      cameraProduct: COOL_MINT,
      ...overrides,
    };
  }

  /** The camera saw two bottles of a product the room does not list go on the shelf. */
  function putOnShelfReading(overrides: Partial<PendingInferenceReview> = {}) {
    return notOnListReading({
      reviewContext: {
        contract: 'semantic-v1',
        itemName: 'Listerine Cool Mint',
        quantity: 2,
        direction: 'add',
      },
      deltas: [
        delta({
          label: 'Listerine Cool Mint',
          confidence: 0,
          signedQuantity: 2,
          unitName: 'bottle',
        }),
      ],
      ...overrides,
    });
  }

  // The add answers once; the alert-level save that follows answers ok.
  function addedOnce(data: Record<string, unknown>) {
    return vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data }), { status: 200 }))
      .mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }));
  }

  const LEFT = 'How many are left?';
  const ALERT = 'Tell me when fewer than this many are left';
  const ON_SHELF = 'How many are on the shelf now?';

  /** The card's open answer area, where its one primary action lives. */
  function answerRegion() {
    return screen.getByRole('region', { name: /answer supply shelf/i });
  }

  it('adds what the camera saw go on the shelf with one tap and nothing to type', async () => {
    const fetchMock = addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 2,
      replayed: false,
    });
    renderPanel([putOnShelfReading()]);

    expect(screen.getByText('New item')).toBeInTheDocument();
    expect(
      screen.getByText('Listerine Cool Mint isn’t on Supply room’s list.'),
    ).toBeInTheDocument();
    const add = screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply room' });
    expect(add).toBeEnabled();
    // The one obvious action: the only primary button, and no field to fill in.
    const region = answerRegion();
    const primaries = region.querySelectorAll('.pm-btn.is-primary');
    expect(primaries).toHaveLength(1);
    expect(primaries[0]).toBe(add);
    expect(within(region).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(region).queryByRole('spinbutton')).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'The camera saw 2 bottles go on the shelf, so its count starts at 2. If some were already there, change it.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nothing changed' }).className).not.toContain(
      'is-primary',
    );
    // The low-stock alert rides the same tap: half the first count, at least 1.
    expect(screen.getByText('Tell me when fewer than 1 are left.')).toBeInTheDocument();

    fireEvent.click(add);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/inference-results/result-add/add-to-room');
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/inventory/item-new');
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'PATCH' });
    expect(JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)).toEqual({ reorder_point: 1 });
    // The count the person confirmed, never the camera's change on top of it,
    // marked as the camera's own so the server checks no other reach is waiting.
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 2,
      count_from_camera: true,
    });
    expect(toastSuccess).toHaveBeenCalledWith(
      'Added to Supply room',
      "2 bottles of Listerine Cool Mint on the shelf now. You'll be told when fewer than 1 are left.",
    );
  });

  it('changes the count or the name only when asked', async () => {
    const fetchMock = addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Cool Mint rinse',
      quantity_on_hand: 5,
      replayed: false,
    });
    renderPanel([putOnShelfReading()]);

    fireEvent.click(screen.getByRole('button', { name: 'Change count, name or alert' }));
    expect(
      screen.queryByRole('button', { name: 'Change count, name or alert' }),
    ).not.toBeInTheDocument();
    const name = screen.getByRole('textbox', { name: 'Name' });
    const count = screen.getByRole('spinbutton', { name: ON_SHELF });
    expect(name).toHaveValue('Listerine Cool Mint');
    expect(count).toHaveValue(2);
    expect(screen.getByText('bottles')).toBeInTheDocument();

    fireEvent.change(count, { target: { value: '' } });
    expect(screen.getByRole('button', { name: /^Add .* to Supply room$/ })).toBeDisabled();
    fireEvent.change(count, { target: { value: '5' } });
    fireEvent.change(name, { target: { value: 'Cool Mint rinse' } });
    // The alert follows the count until someone types their own.
    const alert = screen.getByRole('spinbutton', { name: ALERT });
    expect(alert).toHaveValue(3);
    fireEvent.change(alert, { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add 5 × Cool Mint rinse to Supply room' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      display_name: 'Cool Mint rinse',
      quantity_on_shelf: 5,
    });
    expect(JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)).toEqual({ reorder_point: 4 });
  });

  it('adds with no alert when the level is cleared, and says so if a level fails to save', async () => {
    const fetchMock = addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 2,
      replayed: false,
    });
    renderPanel([putOnShelfReading()]);
    fireEvent.click(screen.getByRole('button', { name: 'Change count, name or alert' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: ALERT }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^Add .* to Supply room$/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(
      'Added to Supply room',
      '2 bottles of Listerine Cool Mint on the shelf now.',
    );

    fetchMock.mockReset();
    refresh.mockClear();
    toastSuccess.mockClear();
    cleanup();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              outcome: 'added',
              inventory_item_id: 'item-new',
              display_name: 'Listerine Cool Mint',
              quantity_on_hand: 2,
              replayed: false,
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 403 }));
    renderPanel([putOnShelfReading()]);
    fireEvent.click(
      screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply room' }),
    );
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // The add stands; the person is told the alert did not.
    expect(toastSuccess).toHaveBeenCalledWith(
      'Added to Supply room',
      '2 bottles of Listerine Cool Mint on the shelf now.',
    );
    expect(toastError).toHaveBeenCalledWith(
      'The alert level was not saved',
      'Set it on the item page so ProcureMate can tell you when it runs low.',
    );
  });

  it('never adds a second row of a product already on the list, even in one tap', async () => {
    addedOnce({
      outcome: 'already_on_list',
      inventory_item_id: 'item-2',
      display_name: 'Gauze',
      added_after_reading: false,
      message: 'Gauze is already on Supply room’s list. Pick it in the list below.',
    });
    renderPanel([putOnShelfReading()]);
    fireEvent.click(
      screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply room' }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/already on Supply room’s list/);
    expect(
      screen.queryByRole('button', { name: /^Add .* to Supply room$/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gauze' })).toHaveAttribute('aria-pressed', 'true');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('asks only how many are left after a take, the name and unit prefilled', () => {
    renderPanel([notOnListReading()]);

    expect(
      screen.getByText('Listerine Cool Mint isn’t on Supply room’s list.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(guidance.message)).not.toBeInTheDocument();
    const add = screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' });
    expect(add.className).toContain('is-primary');
    expect(add).toBeDisabled();
    // One number: the shelf was never counted, so how many are left is the question.
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', { name: ON_SHELF })).not.toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: LEFT })).toHaveValue(null);
    expect(screen.getByText('bottles')).toBeInTheDocument();
    expect(
      screen.getByText('Count what is left on the shelf. That number becomes its count.'),
    ).toBeInTheDocument();
    // The camera saw a real movement: discarding it is never the primary action.
    expect(screen.getByRole('button', { name: 'Nothing changed' }).className).not.toContain(
      'is-primary',
    );
    expect(screen.getByText('If it is one of these after all, pick it:')).toBeInTheDocument();
    // One way to add: the form replaces the add sheet's link here.
    expect(screen.queryByRole('link', { name: /not tracked yet/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Change name or alert' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Listerine Cool Mint');
  });

  it('adds it with the count left and no camera index, then refreshes', async () => {
    const fetchMock = addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 3,
      replayed: false,
    });
    renderPanel([notOnListReading()]);

    fireEvent.change(screen.getByRole('spinbutton', { name: LEFT }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/inference-results/result-add/add-to-room');
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 3,
    });
    expect(toastSuccess).toHaveBeenCalledWith(
      'Added to Supply room',
      "3 bottles of Listerine Cool Mint on the shelf now. You'll be told when fewer than 2 are left.",
    );
    expect(JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)).toEqual({ reorder_point: 2 });
  });

  it('accepts an empty shelf, and needs a name and a count', () => {
    renderPanel([notOnListReading()]);
    const add = () => screen.getByRole('button', { name: /^Add .* to Supply room$/ });
    const count = screen.getByRole('spinbutton', { name: LEFT });

    fireEvent.change(count, { target: { value: '0' } });
    expect(add()).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Change name or alert' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: '   ' } });
    expect(add()).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Cool Mint rinse' },
    });
    fireEvent.change(count, { target: { value: '' } });
    expect(add()).toBeDisabled();
    fireEvent.change(count, { target: { value: '1.5' } });
    expect(add()).toBeDisabled();
  });

  it('keeps the name-and-count form when the reading does not say which way it went', () => {
    const { unmount } = renderPanel([
      notOnListReading({
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Listerine Cool Mint',
          quantity: 1,
          direction: null,
        },
      }),
    ]);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Listerine Cool Mint');
    expect(screen.getByRole('spinbutton', { name: ON_SHELF })).toHaveValue(null);
    expect(screen.getByText(/What the camera saw is already in that number/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }),
    ).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Change (name|count)/ })).not.toBeInTheDocument();
    unmount();

    // A put-back whose count the reading does not state the same way twice.
    renderPanel([
      putOnShelfReading({
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Listerine Cool Mint',
          quantity: 3,
          direction: 'add',
        },
      }),
    ]);
    expect(screen.getByRole('spinbutton', { name: ON_SHELF })).toHaveValue(null);
    expect(
      screen.queryByRole('button', { name: /^Add \d+ × Listerine Cool Mint/ }),
    ).not.toBeInTheDocument();
  });

  it('asks for the shelf count while another reading of the product is waiting', async () => {
    // Two reaches stocked it: a one tap would write this reach alone, and the
    // other card could never be applied after the add.
    const fetchMock = addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 3,
      replayed: false,
    });
    const { unmount } = renderPanel([putOnShelfReading({ sameProductPending: true })]);
    expect(screen.getByText('New item')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Listerine Cool Mint');
    const count = screen.getByRole('spinbutton', { name: ON_SHELF });
    expect(count).toHaveValue(null);
    expect(screen.getByText(/What the camera saw is already in that number/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Add \d+ × / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change (name|count)/ })).not.toBeInTheDocument();
    fireEvent.change(count, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 3,
    });
    unmount();

    // After a take too: the shelf count, not how many are left of this reach.
    const taken = renderPanel([notOnListReading({ sameProductPending: true })]);
    expect(screen.getByRole('spinbutton', { name: ON_SHELF })).toHaveValue(null);
    expect(screen.queryByRole('spinbutton', { name: LEFT })).not.toBeInTheDocument();
    taken.unmount();

    // A queue that could not tell whether one is waiting holds the one tap back too.
    renderPanel([putOnShelfReading({ sameProductPending: null })]);
    expect(screen.getByRole('spinbutton', { name: ON_SHELF })).toHaveValue(null);
    expect(screen.queryByRole('button', { name: /^Add \d+ × / })).not.toBeInTheDocument();
  });

  it('turns the one tap into the shelf count when the server finds another reading waiting', async () => {
    const message =
      'Another camera reading in Supply room may be more of this product. Count what is on the shelf now and add that number.';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: { message, code: 'count_needed' } }), {
        status: 409,
      }),
    );
    renderPanel([putOnShelfReading()]);
    fireEvent.click(
      screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply room' }),
    );

    expect(await screen.findByText(message)).toBeInTheDocument();
    // At once, without waiting for the refresh: no one tap left to press again.
    expect(screen.queryByRole('button', { name: /^Add \d+ × / })).not.toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: ON_SHELF })).toHaveValue(null);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Listerine Cool Mint');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('drops an open one tap when a refresh shows another reading of the product', async () => {
    // The page refreshes itself while a card stays open: the second reach's
    // reading must turn the open "Add 2 ×" into the shelf count, never post 2.
    const fetchMock = addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 5,
      replayed: false,
    });
    const { rerender } = renderPanel([putOnShelfReading()]);
    expect(
      screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply room' }),
    ).toBeInTheDocument();

    rerender(
      <AgentDetectionsPanel
        reviews={[putOnShelfReading({ sameProductPending: true })]}
        items={roomItems}
        page={1}
        pageSize={10}
        total={1}
      />,
    );
    expect(screen.queryByRole('button', { name: /^Add \d+ × / })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Listerine Cool Mint');
    const count = screen.getByRole('spinbutton', { name: ON_SHELF });
    expect(count).toHaveValue(null);
    const add = screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' });
    expect(add).toBeDisabled();
    fireEvent.change(count, { target: { value: '5' } });
    fireEvent.click(add);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 5,
    });
  });

  it('answers a retry with what the database holds', async () => {
    addedOnce({
      outcome: 'added',
      inventory_item_id: 'item-new',
      display_name: 'Listerine Cool Mint',
      quantity_on_hand: 8,
      replayed: true,
    });
    renderPanel([notOnListReading()]);
    fireEvent.change(screen.getByRole('spinbutton', { name: LEFT }), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        'Already added',
        '8 bottles of Listerine Cool Mint on the shelf now.',
      ),
    );
  });

  it('leads to the row already on the list instead of adding a second one', async () => {
    addedOnce({
      outcome: 'already_on_list',
      inventory_item_id: 'item-2',
      display_name: 'Gauze',
      added_after_reading: false,
      message: 'Gauze is already on Supply room’s list. Pick it in the list below.',
    });
    renderPanel([notOnListReading()]);
    fireEvent.change(screen.getByRole('spinbutton', { name: LEFT }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Gauze is already on Supply room’s list. Pick it in the list below.',
    );
    // The form closes so the name cannot be retyped into a second row.
    expect(screen.queryByRole('spinbutton', { name: LEFT })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gauze' })).toHaveAttribute('aria-pressed', 'true');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('picks nothing when the row on the list was added after the camera saw it', async () => {
    addedOnce({
      outcome: 'already_on_list',
      inventory_item_id: 'item-2',
      display_name: 'Gauze',
      added_after_reading: true,
      message:
        'You added Gauze after this change, so its count already includes it. Choose Nothing changed.',
    });
    renderPanel([notOnListReading()]);
    fireEvent.change(screen.getByRole('spinbutton', { name: LEFT }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Choose Nothing changed/);
    expect(screen.getByRole('button', { name: 'Gauze' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('falls back to the add sheet while the add is not deployed yet', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            message: 'Adding from the camera card is not available yet.',
            code: 'not_available',
          },
        }),
        { status: 503 },
      ),
    );
    renderPanel([putOnShelfReading()]);
    fireEvent.click(
      screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply room' }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/not available yet/);
    expect(
      screen.getByRole('link', { name: 'Not tracked yet? Add it to Supply room' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('New item')).not.toBeInTheDocument();
  });

  it('offers adding as a secondary choice when the camera could not tell which item', () => {
    renderPanel([notOnListReading({ catalogStatus: 'uncertain' })]);

    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument();
    const open = screen.getByRole('button', { name: 'Not tracked yet? Add it to Supply room' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(open);
    expect(open).toHaveAttribute('aria-expanded', 'true');
    const add = screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' });
    expect(add.className).not.toContain('is-primary');
    expect(screen.queryByRole('link', { name: /not tracked yet/i })).not.toBeInTheDocument();
  });

  it('keeps a second-choice add a name and a typed count, even for a put-back', () => {
    renderPanel([putOnShelfReading({ catalogStatus: 'uncertain' })]);

    expect(screen.queryByText('New item')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Not tracked yet? Add it to Supply room' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Listerine Cool Mint');
    expect(screen.getByRole('spinbutton', { name: ON_SHELF })).toHaveValue(null);
    expect(
      screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply room' }),
    ).toBeDisabled();
  });

  it('lists an item with the very name the camera read first, and leads with picking it', () => {
    renderPanel([notOnListReading()], {
      items: [
        ...roomItems,
        { id: 'item-9', name: 'Listerine Cool Mint', roomId: 'room-1', roomName: 'Supply room' },
      ],
    });

    const list = screen.getByRole('list', { name: /items in supply room/i });
    expect(within(list).getAllByRole('button')[0]).toHaveTextContent('Listerine Cool Mint');
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Not tracked yet? Add it to Supply room' }),
    ).toBeInTheDocument();
  });

  it('lists the likeliest items first when the camera could not tell which, picking none', () => {
    const cabinet = [
      'Brut Classic Splash-On',
      'Listerine Cool Mint Antiseptic Mouthwash',
      'Listerine Total Care Alcohol Free Mouthwash (small)',
      'Listerine Total Care Mouthwash',
    ].map((name, index) => ({ id: `c-${index}`, name, roomId: 'room-1', roomName: 'Supply room' }));
    renderPanel(
      [
        {
          ...unsuggestedReading('LISTERINE TOTAL CARE', { signedQuantity: -1, unitName: 'bottle' }),
          catalogStatus: 'uncertain',
          cameraProduct: { ...COOL_MINT, brand: 'LISTERINE', name: 'TOTAL CARE' },
        },
      ],
      { items: cabinet },
    );

    const list = screen.getByRole('list', { name: /items in supply room/i });
    const buttons = within(list).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Listerine Total Care Mouthwash',
      'Listerine Total Care Alcohol Free Mouthwash (small)',
      'Listerine Cool Mint Antiseptic Mouthwash',
      'Brut Classic Splash-On',
    ]);
    expect(buttons.every((button) => button.getAttribute('aria-pressed') === 'false')).toBe(true);
    // "Nothing changed" stays a separate, quiet action on a reading that could not tell which item.
    expect(screen.getByRole('button', { name: 'Nothing changed' }).className).toContain('is-ghost');
  });

  it('leaves a package-less reading without an invented unit', () => {
    renderPanel([unsuggestedReading('Acme Rice Brown 1 kg', { unitName: null })]);
    expect(screen.getByText('Camera saw: 3 taken')).toBeInTheDocument();
  });

  it('keeps the one tap when the label names the very item the gate suggested', () => {
    renderPanel([
      questionReview({
        activityNote: null,
        guidance,
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Water',
          quantity: 2,
          direction: 'remove',
        },
        deltas: [
          delta({
            label: 'Water',
            suggestedInventoryItemId: 'item-1',
            confidence: 0,
            signedQuantity: -2,
          }),
        ],
      }),
    ]);

    expect(screen.getByText('Confirm one change')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^confirm change$/i })).toBeInTheDocument();
    expect(screen.queryByText(/^Camera saw:/i)).not.toBeInTheDocument();
  });

  it('never makes a one-tap of a camera label that exactly names a room item', () => {
    // Since Helper 0.3.23 a text-v1 name is a label the cloud reader read. It may
    // equal an item's name and still be the wrong unit or package: only the
    // database gate's attachment picks an item, so the card lists it first instead.
    renderPanel([
      questionReview({
        activityNote: null,
        reviewContext: {
          contract: 'text-v1',
          itemName: 'Gauze',
          quantity: 2,
          direction: 'remove',
          source: 'camera',
        },
      }),
    ]);

    expect(
      screen.queryByRole('button', { name: /2 gauze taken — confirm/i }),
    ).not.toBeInTheDocument();
    const [first] = within(
      screen.getByRole('list', { name: /items in supply room/i }),
    ).getAllByRole('button');
    expect(first).toHaveAccessibleName('Gauze');
  });

  it.each(['Water', null])(
    'clears the count when a camera hint named %s is picked onto an item counted in cases',
    (itemName) => {
      renderPanel(
        [
          questionReview({
            activityNote: null,
            reviewContext: {
              contract: 'text-v1',
              itemName,
              quantity: 2,
              direction: 'remove',
              source: 'camera',
            },
          }),
        ],
        {
          items: [
            {
              id: 'item-1',
              name: 'Water',
              roomId: 'room-1',
              roomName: 'Supply room',
              unit: 'case',
            },
            { id: 'item-2', name: 'Gauze', roomId: 'room-1', roomName: 'Supply room' },
          ],
        },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Water' }));
      // Two of whatever the camera saw are not two cases.
      expect(screen.getByRole('spinbutton')).toHaveValue(null);
    },
  );

  it.each(['Water', null])(
    'keeps the count when a camera hint named %s is picked onto an item counted one at a time',
    (itemName) => {
      renderPanel([
        questionReview({
          activityNote: null,
          reviewContext: {
            contract: 'text-v1',
            itemName,
            quantity: 2,
            direction: 'remove',
            source: 'camera',
          },
        }),
      ]);

      fireEvent.click(screen.getAllByRole('button', { name: 'Water' })[0]!);
      expect(screen.getByRole('spinbutton')).toHaveValue(2);
    },
  );
});

describe('<AgentDetectionsPanel> — room-catalog proposals (PM-600)', () => {
  const roomId = '22222222-2222-4222-a222-222222222222';
  const selectedId = '11111111-1111-4111-a111-111111111111';
  const correctedId = '44444444-4444-4444-a444-444444444444';
  const observedName = 'Acme Rice Brown 1 kg';
  const selectedName = 'Pantry brown rice bags';
  const items = [
    { id: selectedId, name: selectedName, roomId, roomName: 'Supply room' },
    { id: correctedId, name: 'White rice bags', roomId, roomName: 'Supply room' },
  ];

  function catalogReview(quantity = -3) {
    const body = semanticResultIngestSchema.parse({
      contract: 'semantic-v1',
      camera_id: '33333333-3333-4333-a333-333333333333',
      room_id: roomId,
      agent_request_id: 'catalog-event-1',
      captured_at: new Date().toISOString(),
      config_revision: 'monitoring-v1:test',
      observation: {
        product: {
          name: 'Rice',
          brand: 'Acme',
          variant: 'Brown',
          size: '1 kg',
          package_type: 'bag',
        },
        quantity: Math.abs(quantity),
        quantity_basis: 'package_count',
        direction: quantity < 0 ? 'taken' : 'added',
        model_id: `sha256:${'a'.repeat(64)}`,
        policy_id: `sha256:${'b'.repeat(64)}`,
      },
      catalog_selection: {
        contract: 'room-catalog-v1',
        snapshot_id: `sha256:${'c'.repeat(64)}`,
        status: 'matched',
        inventory_item_id: selectedId,
      },
      observed_label: { visible_text: 'ACME BROWN RICE 1 kg', identity_readable: true },
      quantity_evidence: {
        kind: 'individual',
        packages_moved: Math.abs(quantity),
        units_per_package: 1,
        label_text: '',
        before: 10,
        after: 10 + quantity,
      },
    });
    const prepared = buildSemanticResult(body);
    // The SQL review gate leaves the observed label/count intact and attaches
    // only the checked room target, as suggested_inventory_item_id.
    const [review] = buildPendingInferenceReviews([
      {
        id: 'catalog-result',
        camera_id: body.camera_id,
        captured_at: body.captured_at,
        camera_label: 'Supply shelf',
        room_id: roomId,
        room_name: 'Supply room',
        thumbnail_url: null,
        thumbnail_path: null,
        summary: { ...prepared.summary, review_reason: 'semantic_policy_not_accepted' },
        pending_deltas: prepared.deltas.map((entry) => ({
          ...entry,
          source_index: 0,
          confidence: 0,
          suggested_inventory_item_id: selectedId,
        })),
      },
    ]);
    expect(prepared.summary.observed_label).toEqual(body.observed_label);
    expect(prepared.summary.semantic.product.name).toBe('Rice');
    expect(review?.reviewContext?.itemName).toBe(observedName);
    expect(review?.deltas[0]?.label).toBe(observedName);
    expect(review?.deltas[0]?.signedQuantity).toBe(quantity);
    return review!;
  }

  it.each([-3, 3])(
    'confirms the named catalog target with the exact signed quantity %s',
    async (quantity) => {
      const fetchMock = okOnce();
      renderPanel([catalogReview(quantity)], { items });
      expect(screen.getByText(`3 × ${selectedName}`)).toBeInTheDocument();
      expect(screen.getByText(`Camera read: ${observedName}`)).toBeInTheDocument();
      expect(screen.queryByText(/% sure/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toBe('/api/inference-results/catalog-result/review');
      expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
        action: 'approve_items',
        items: [{ source_index: 0, inventory_item_id: selectedId, quantity }],
      });
    },
  );

  it('lets staff correct the selected item, direction and quantity without changing camera evidence', async () => {
    const fetchMock = okOnce();
    const review = catalogReview();
    renderPanel([review], { items });
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: correctedId },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Movement' }), {
      target: { value: 'add' },
    });
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'How many White rice bags were put back' }),
      {
        target: { value: '4' },
      },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: correctedId, quantity: 4 }],
    });
    expect(review.deltas[0]?.label).toBe(observedName);
    expect(review.deltas[0]?.signedQuantity).toBe(-3);
  });

  // D23: a reviewer who names a different item than the suggestion teaches the
  // camera's label; a one-tap confirm of the suggestion teaches nothing. The
  // database decides which by comparing the sent item with the stamped
  // suggestion, so the web has to send the reading's source index with a pick.
  it('links a different-item pick to the camera’s reading so the label is learned', async () => {
    const fetchMock = okOnce();
    renderPanel([catalogReview()], { items });
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: correctedId },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: correctedId, quantity: -3 }],
    });
  });

  it('a one-tap confirm sends only the suggested item, which teaches nothing', async () => {
    const fetchMock = okOnce();
    const review = catalogReview();
    renderPanel([review], { items });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [item] = (
      JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as {
        items: { source_index: number | null; inventory_item_id: string }[];
      }
    ).items;
    expect(item?.inventory_item_id).toBe(review.deltas[0]?.suggestedInventoryItemId);
    expect(item?.source_index).toBe(review.deltas[0]?.sourceIndex);
  });

  it('keeps a pick that reverses the reading’s direction a fresh statement', async () => {
    // The database refuses an edit that reverses a detected direction, so an
    // answer that does is sent as the reviewer's own statement instead.
    const fetchMock = okOnce();
    renderPanel([catalogReview()], { items });
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), {
      target: { value: correctedId },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Movement' }), {
      target: { value: 'add' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: correctedId, quantity: 3 }],
    });
  });

  it('dismisses a selected match without approving a delta', async () => {
    const fetchMock = okOnce();
    renderPanel([catalogReview()], { items });
    fireEvent.click(screen.getByRole('button', { name: 'Nothing changed' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({ action: 'reject' });
  });

  it.each(['removed', 'moved'])(
    'requires an item choice after the selected target was %s',
    (change) => {
      renderPanel([catalogReview()], {
        items:
          change === 'removed'
            ? items.filter((item) => item.id !== selectedId)
            : items.map((item) =>
                item.id === selectedId ? { ...item, roomId: 'another-room' } : item,
              ),
      });
      expect(screen.queryByRole('button', { name: 'Confirm change' })).not.toBeInTheDocument();
      expect(screen.getByText(`Camera recognized ${observedName}.`)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'White rice bags' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Nothing changed' })).toBeInTheDocument();
    },
  );
});

describe('<AgentDetectionsPanel> — units and items added after the reading', () => {
  const guidance = inferenceReviewGuidance({ review_reason: 'semantic_policy_not_accepted' })!;
  const SOAP_ID = '66666666-6666-4666-a666-666666666666';
  const capturedAt = '2026-10-12T10:00:00.000Z';

  /** The camera chose Soap, but the gate held it back: Soap is counted otherwise. */
  function heldBack(overrides: Partial<PendingInferenceReview> = {}) {
    return questionReview({
      activityNote: null,
      guidance,
      capturedAt,
      receivedAt: '2026-10-12T10:00:02.000Z',
      reviewContext: {
        contract: 'semantic-v1',
        itemName: 'Dial Soap',
        quantity: 1,
        direction: 'remove',
      },
      deltas: [
        delta({ label: 'Dial Soap', confidence: 0, signedQuantity: -1, unitName: 'bottle' }),
      ],
      catalogStatus: 'matched',
      catalogChoiceId: SOAP_ID,
      catalogStampReason: 'unit_mismatch',
      cameraProduct: { brand: 'Dial', name: 'Soap', variant: '', size: '', packageType: 'bottle' },
      ...overrides,
    });
  }

  function room(unit: string | null, extra: Partial<Record<string, unknown>> = {}) {
    return [
      { id: 'item-1', name: 'Water', roomId: 'room-1', roomName: 'Supply room' },
      {
        id: SOAP_ID,
        name: 'Soap',
        roomId: 'room-1',
        roomName: 'Supply room',
        unit,
        quantityOnHand: 50,
        createdAt: '2026-01-01T00:00:00.000Z',
        ...extra,
      },
    ];
  }

  it('lists the camera’s choice first without picking it', () => {
    renderPanel([heldBack()], { items: room('each') });
    const buttons = within(
      screen.getByRole('list', { name: /items in supply room/i }),
    ).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['Soap', 'Water']);
    expect(buttons.every((button) => button.getAttribute('aria-pressed') === 'false')).toBe(true);
  });

  it('asks whether one item is one bottle, with the count it would read', () => {
    renderPanel([heldBack()], { items: room('each') });
    expect(
      screen.getByText(
        'The camera thinks this is Soap and counted bottles. Is one Soap one bottle? Your 50 on hand would read 50 bottles.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'No, open Soap' })).toHaveAttribute(
      'href',
      `/inventory/${SOAP_ID}`,
    );
    expect(screen.getByText(/No count changes/)).toBeInTheDocument();
  });

  it('counts the item in bottles with one PATCH and no review answer, then picks it', async () => {
    const fetchMock = okOnce();
    renderPanel([heldBack()], { items: room('ea') });
    fireEvent.click(screen.getByRole('button', { name: 'Yes, count in bottles' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/inventory/${SOAP_ID}`);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'PATCH' });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({ unit: 'bottle' });
    expect(toastSuccess).toHaveBeenCalledWith(
      'Soap is now counted in bottles',
      'No count changed.',
    );
    expect(screen.getByRole('button', { name: 'Soap' })).toHaveAttribute('aria-pressed', 'true');
    // Still to confirm: the camera's own count, one at a time until the refresh lands.
    expect(screen.getByRole('button', { name: '1 Soap taken — confirm' })).toBeEnabled();
  });

  it('asks nothing once the item is counted in bottles', () => {
    renderPanel([heldBack()], { items: room('bottle') });
    expect(screen.queryByRole('button', { name: /count in bottles/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/The camera thinks this is Soap/)).not.toBeInTheDocument();
  });

  it('only says which unit to answer in for an item counted in cases', () => {
    renderPanel([heldBack()], { items: room('case') });
    expect(
      screen.getByText(
        'The camera thinks this is Soap. It counted bottles, but Soap is counted in cases. If it is Soap, enter the change in cases.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /count in/i })).not.toBeInTheDocument();
  });

  it('asks for a case item’s change in cases, never applying the camera’s bottle count', async () => {
    const fetchMock = okOnce();
    renderPanel([heldBack()], { items: room('case') });
    fireEvent.click(screen.getByRole('button', { name: 'Soap' }));
    const cases = () =>
      screen.getByRole('spinbutton', { name: 'How many cases of Soap were taken' });
    expect(cases()).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'Enter how many cases were taken' })).toBeDisabled();
    expect(
      screen.getByText(/If only part of one was taken, choose Nothing changed/),
    ).toBeInTheDocument();

    // An item counted like the camera gets the camera's count back.
    fireEvent.click(screen.getByRole('button', { name: 'Water' }));
    expect(screen.getByRole('spinbutton', { name: 'How many Water were taken' })).toHaveValue(1);
    fireEvent.click(screen.getByRole('button', { name: 'Soap' }));
    expect(cases()).toHaveValue(null);

    fireEvent.change(cases(), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '1 case of Soap taken — confirm' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toMatchObject({
      items: [{ inventory_item_id: SOAP_ID, quantity: -1 }],
    });
  });

  it('warns, and holds the answer, for an item added after the camera saw the change', () => {
    renderPanel([heldBack()], {
      items: room('bottle', { createdAt: '2026-10-12T10:30:00.000Z' }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Soap' }));
    expect(
      screen.getByText(
        /You added Soap after the camera saw this, so its count already includes it/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '1 bottle of Soap taken — confirm' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Correct Soap’s count' })).toHaveAttribute(
      'href',
      `/inventory/${SOAP_ID}`,
    );
  });
});

describe('<AgentDetectionsPanel> — a repeated problem is one cause, not many questions', () => {
  const cameras = [
    { id: 'camera-1', label: 'Supply shelf', total: 4, unidentified: 4 },
    { id: 'camera-2', label: 'Pantry', total: 1, unidentified: 1 },
  ];

  it('names the camera that keeps asking and points at the fix', () => {
    renderPanel([questionReview()], { total: 5, cameras });
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(/supply shelf/i);
    expect(note).toHaveTextContent(/camera angle or lighting/i);
    expect(within(note).getByRole('link', { name: /adjust its camera area/i })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
  });

  it('stays quiet below the threshold and inside a single-camera view', () => {
    renderPanel([questionReview()], {
      total: 3,
      cameras: [
        { id: 'camera-1', label: 'Supply shelf', total: 2, unidentified: 2 },
        { id: 'camera-2', label: 'Pantry', total: 1, unidentified: 1 },
      ],
    });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();

    renderPanel([questionReview()], { total: 4, cameras, cameraId: 'camera-1' });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('ignores readings that name the product and only wait for a person', () => {
    // Auto-apply is off for every org, so a working camera queues every
    // reading it identified; those are not grabs it cannot identify.
    renderPanel([suggestionReview()], {
      total: 9,
      cameras: [{ id: 'camera-1', label: 'Supply shelf', total: 9, unidentified: 0 }],
    });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /adjust camera area/i })).not.toBeInTheDocument();
  });

  it('offers the camera-area fix only on a grab the camera could not identify', () => {
    renderPanel([questionReview()]);
    expect(screen.getByRole('link', { name: 'Adjust camera area' })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
  });
});

describe('<AgentDetectionsPanel> — never a dead end', () => {
  it('links straight to the item when the room does not hold that many', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          error: { message: REMOVAL_EXCEEDS_STOCK, code: 'conflict' },
        }),
        { status: 409 },
      ),
    );
    renderPanel([suggestionReview()]);

    fireEvent.click(screen.getByRole('button', { name: /^confirm change$/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(REMOVAL_EXCEEDS_STOCK);
    expect(within(alert).getByRole('link', { name: 'Correct Water’s count' })).toHaveAttribute(
      'href',
      '/inventory/item-1',
    );
  });

  it('offers no item link for any other refusal', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ok: false, error: { message: 'Not allowed', code: 'forbidden' } }),
        { status: 403 },
      ),
    );
    renderPanel([suggestionReview()]);

    fireEvent.click(screen.getByRole('button', { name: /^confirm change$/i }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).queryByRole('link')).not.toBeInTheDocument();
  });

  it('returns from adding an untracked item to the same question', () => {
    renderPanel([questionReview({ resultId: 'result-4' })], { page: 2, cameraId: 'camera-1' });
    const add = screen.getByRole('link', { name: /add it to supply room/i });
    const href = new URL(add.getAttribute('href')!, 'https://example.test');
    expect(href.pathname).toBe('/inventory/review');
    expect(href.searchParams.get('reviewPage')).toBe('2');
    expect(href.searchParams.get('camera')).toBe('camera-1');
    expect(href.searchParams.get('add')).toBe('1');
    expect(href.searchParams.get('reviewRoom')).toBe('room-1');
    expect(href.searchParams.get('reviewResult')).toBe('result-4');
    expect(href.hash).toBe('#camera-review-result-4');
  });
});

describe('<AgentDetectionsPanel> — dismiss all (PM-456, kept by design)', () => {
  it('dismisses everything in one set-based request after an explicit confirmation', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: { dismissed: 12 } }), { status: 200 }),
      );
    renderPanel([questionReview()], { total: 12 });

    fireEvent.click(screen.getByRole('button', { name: /dismiss all 12/i }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());

    expect(confirm).toHaveBeenCalledTimes(1);
    const confirmation = confirm.mock.calls[0]?.[0] as
      { destructive?: boolean; title?: string } | undefined;
    expect(confirmation?.destructive).toBe(true);
    expect(confirmation?.title).toMatch(/discard/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/inference-results/dismiss-all');
    expect(toastSuccess).toHaveBeenCalledWith('12 dismissed', 'No inventory counts changed.');
    expect(refresh).toHaveBeenCalled();
  });

  it('does nothing when the confirmation is declined', async () => {
    confirm.mockResolvedValue(false);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    renderPanel([questionReview()], { total: 3 });

    fireEvent.click(screen.getByRole('button', { name: /dismiss all 3/i }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('reports failure inline as an alert and never refreshes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: { message: 'Not allowed' } }), {
        status: 403,
      }),
    );
    renderPanel([questionReview()], { total: 2 });

    fireEvent.click(screen.getByRole('button', { name: /dismiss all 2/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not allowed'));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('admits uncertainty when the network drops mid-request', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderPanel([questionReview()], { total: 2 });

    fireEvent.click(screen.getByRole('button', { name: /dismiss all 2/i }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/may not have gone through/i),
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it('floors an over-capped backlog as N+ and discards beyond what it shows', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: { dismissed: 812 } }), { status: 200 }),
    );
    renderPanel([questionReview()], { total: 500, mayHaveMore: true });

    fireEvent.click(screen.getByRole('button', { name: /dismiss all 500\+/i }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ confirmLabel: 'Discard everything' }),
    );
    expect(toastSuccess).toHaveBeenCalledWith('812 dismissed', 'No inventory counts changed.');
  });

  it('scopes the sweep to one camera and says so', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: { dismissed: 4 } }), { status: 200 }),
      );
    renderPanel([questionReview()], {
      total: 4,
      cameraId: 'camera-1',
      cameras: [{ id: 'camera-1', label: 'Supply shelf', total: 4, unidentified: 0 }],
    });

    fireEvent.click(screen.getByRole('button', { name: /dismiss all 4 from this camera/i }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      camera_id: 'camera-1',
    });
  });

  it('offers per-camera scope chips when several cameras have questions', () => {
    renderPanel([questionReview()], {
      total: 5,
      cameras: [
        { id: 'camera-1', label: 'Supply shelf', total: 4, unidentified: 0 },
        { id: 'camera-2', label: 'Pantry', total: 1, unidentified: 0 },
      ],
    });
    expect(screen.getByRole('link', { name: /pantry · 1/i })).toHaveAttribute(
      'href',
      expect.stringContaining('camera=camera-2'),
    );
  });
});

describe('<AgentDetectionsPanel> — states and structure', () => {
  it('rewards an empty org queue instead of rendering a blank', () => {
    renderPanel([], { total: 0 });
    expect(screen.getByText('Nothing needs your attention')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /view camera activity/i })).toHaveAttribute(
      'href',
      '/timeline?source=camera',
    );
  });

  it('keeps a camera-scoped empty state honest about other cameras', () => {
    renderPanel([], { total: 0, cameraId: 'camera-1' });
    expect(screen.getByText('Nothing waiting from this camera')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /see every camera/i })).toBeInTheDocument();
  });

  it('recovers a stale later page with a link back to the first questions', () => {
    renderPanel([], { total: 12, page: 2 });
    expect(screen.getByText('This page is now clear')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back to the first questions/i })).toHaveAttribute(
      'href',
      '/inventory/review?reviewPage=1',
    );
  });

  it('opens one question at a time', () => {
    renderPanel([questionReview(), questionReview({ resultId: 'result-2' })], { total: 2 });
    expect(screen.getAllByText(QUESTION_NOTE)).toHaveLength(1);

    // Toggling the second card closes the first — never two open editors.
    const toggles = screen
      .getAllByRole('button')
      .filter((button) => button.getAttribute('aria-expanded') !== null);
    expect(toggles).toHaveLength(2);
    fireEvent.click(toggles[1]!);
    expect(screen.getAllByText(QUESTION_NOTE)).toHaveLength(1);
    expect(toggles[0]).toHaveAttribute('aria-expanded', 'false');
    expect(toggles[1]).toHaveAttribute('aria-expanded', 'true');
  });

  it('names each waiting change in the list and can close the open one', () => {
    renderPanel(
      [
        questionReview(),
        questionReview({
          resultId: 'result-2',
          roomName: null,
          reviewContext: { contract: 'text-v1', itemName: 'Soap', quantity: 1, direction: 'add' },
        }),
      ],
      { total: 2 },
    );
    const list = screen.getByRole('navigation', { name: 'Changes to review' });
    const rows = within(list).getAllByRole('button');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAccessibleName(/^Taken:\s?Identify the item/);
    expect(rows[0]).toHaveTextContent('Supply room');
    // No room name: the camera's label stands in.
    expect(rows[1]).toHaveAccessibleName(/^Put back:\s?Soap/);
    expect(rows[1]).toHaveTextContent('Supply shelf');

    fireEvent.click(rows[0]!);
    expect(rows[0]).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('heading', { name: 'Choose a change to review' })).toBeVisible();
    expect(screen.queryByText(QUESTION_NOTE)).not.toBeInTheDocument();
  });

  it('continues beyond bounded totals without declaring an empty scan all-clear', () => {
    renderPanel([], { total: 1000, page: 101, mayHaveMore: true, hasNextPage: true });
    expect(screen.queryByText('Nothing needs your attention')).not.toBeInTheDocument();
    expect(screen.getByText('There are newer questions to check.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Next questions' })).toHaveAttribute(
      'href',
      '/inventory/review?reviewPage=102',
    );
  });

  it('offers the next page after the aggregate count limit', () => {
    renderPanel([questionReview()], {
      total: 1000,
      page: 100,
      mayHaveMore: true,
      hasNextPage: true,
    });
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute(
      'href',
      '/inventory/review?reviewPage=101',
    );
  });

  it('pages the queue without losing the camera scope', () => {
    renderPanel([questionReview()], { total: 25, page: 2, cameraId: 'camera-1' });
    expect(screen.getByRole('link', { name: 'Previous' })).toHaveAttribute(
      'href',
      '/inventory/review?reviewPage=1&camera=camera-1',
    );
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute(
      'href',
      '/inventory/review?reviewPage=3&camera=camera-1',
    );
  });

  it('never resurrects the retired automatic-counts control or the bulk approve bar', () => {
    renderPanel([questionReview(), suggestionReview({ resultId: 'result-2' })], { total: 2 });
    expect(screen.queryByText(/automatic counts/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /confirm all/i })).not.toBeInTheDocument();
  });
});

it('reopens the selected review after returning from local evidence', () => {
  window.history.replaceState(null, '', '/inventory/review#camera-review-result-2');
  renderPanel([questionReview(), questionReview({ resultId: 'result-2' })], { total: 2 });
  const toggles = screen
    .getAllByRole('button')
    .filter((button) => button.hasAttribute('aria-expanded'));
  expect(toggles[0]).toHaveAttribute('aria-expanded', 'false');
  expect(toggles[1]).toHaveAttribute('aria-expanded', 'true');
});

it.each(['', '#camera-review-result-1'])(
  'collapses the initially open card with one click (%s)',
  (hash) => {
    window.history.replaceState(null, '', `/inventory/review${hash}`);
    renderPanel([questionReview()]);
    const toggle = screen
      .getAllByRole('button')
      .find((button) => button.hasAttribute('aria-expanded'))!;
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  },
);

it('explains that a lost review response may already have saved and offers refresh', async () => {
  refresh.mockClear();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Network lost')));
  renderPanel([questionReview()]);
  fireEvent.click(screen.getByRole('button', { name: 'Nothing changed' }));
  expect(await screen.findByText(/Your answer may have been saved/)).toBeInTheDocument();
  refresh.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh review queue' }));
  expect(refresh).toHaveBeenCalledOnce();
});

it('moves through the loaded changes without approving or losing the page context', () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  renderPanel([questionReview(), questionReview({ resultId: 'result-2' })], { total: 2 });
  expect(screen.getByRole('button', { name: 'Previous change' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Next change' }));
  expect(screen.getByText('Change 2 of 2 on this page')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Next change' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Previous change' }));
  expect(screen.getByText('Change 1 of 2 on this page')).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('uses the editable sentence and cancels without submitting an inventory change', () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  renderPanel([suggestionReview()]);
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(screen.getByRole('combobox', { name: 'Item' })).toHaveValue('item-1');
  expect(screen.getByLabelText('Correct the change')).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Movement' })).toHaveValue('remove');
  expect(screen.getByText('What changed?')).toBeInTheDocument();
  expect(screen.queryByText('Choose the item, movement, and amount:')).not.toBeInTheDocument();
  expect(screen.queryByRole('list', { name: /items in supply room/i })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), { target: { value: 'item-2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('combobox', { name: 'Item' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Edit details' })).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('keeps the sentence safe when the item is cleared or the amount is invalid', () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  renderPanel([suggestionReview()]);
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } });
  expect(screen.getByRole('button', { name: 'Confirm change' })).toBeDisabled();
  fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), { target: { value: '' } });
  expect(screen.getByRole('spinbutton')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Confirm change' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox', { name: 'Item' }), { target: { value: 'item-1' } });
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '1' } });
  expect(screen.getByRole('button', { name: 'Confirm change' })).toBeEnabled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('writes the exact capture time only in the browser, so the server zone never shows', () => {
  const capturedAt = '2026-10-21T11:52:00.000Z';
  const panel = (
    <AgentDetectionsPanel
      reviews={[suggestionReview({ capturedAt })]}
      items={roomItems}
      page={1}
      pageSize={10}
      total={1}
    />
  );
  const html = renderToString(panel);
  expect(html).toContain(`dateTime="${capturedAt}"`);
  expect(html).not.toMatch(/<time[^>]*title=/);

  render(panel);
  const time = within(screen.getByRole('navigation', { name: 'Changes to review' })).getByText(
    (_, element) => element?.tagName === 'TIME',
  );
  expect(time).toHaveAttribute('datetime', capturedAt);
  expect(time).toHaveAttribute('title', new Date(capturedAt).toLocaleString());
});

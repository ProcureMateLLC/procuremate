import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog';
import {
  STARTING_STOCK_NOTICE_NEEDED,
  STARTING_STOCK_REFUSALS,
  type StartingStockPlan,
} from '@/lib/cameras/starting-stock';
import { StartingStockForm } from '../starting-stock-form';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const cameraId = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a01';
const otherCamera = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a03';
const ticketId = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a31';
const soap = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a21';
const rice = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a22';
const tea = '0d3c7a52-6f1e-4b4a-9c39-0f8f4b0c1a23';
const SERVER_NOW = '2026-10-21T15:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(SERVER_NOW) + minutes * 60_000).toISOString();

function plan(overrides: Partial<StartingStockPlan> = {}): StartingStockPlan {
  return {
    state: 'ready',
    roomName: 'Pantry',
    blockers: [],
    waiting: {
      total: 0,
      inReviewList: 0,
      older: 0,
      processing: 0,
      rows: [],
      reviewHref: `/inventory/review?camera=${cameraId}`,
    },
    cameras: { count: 1, activeCount: 1, pausedIds: [] },
    lastCountedLabel: 'Not counted yet',
    policyWarning: false,
    pause: 'confirmed',
    ...overrides,
  };
}

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: ticketId,
    room_id: cameraId,
    room_name: 'Pantry',
    expires_at: at(30),
    server_now: SERVER_NOW,
    paused_camera_ids: [cameraId],
    closed_readings: 0,
    items: [
      {
        inventory_item_id: soap,
        display_name: 'Soap',
        unit: 'box',
        canonical_unit: null,
        quantity_on_hand: 4,
      },
      {
        inventory_item_id: rice,
        display_name: 'Rice',
        unit: null,
        canonical_unit: 'each',
        quantity_on_hand: 2,
      },
    ],
    ...overrides,
  };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: ticketId,
    replayed: false,
    kept_count: 0,
    closed_readings: 0,
    paused_camera_ids: [cameraId],
    pause_unconfirmed: false,
    ...overrides,
  };
}

// The route answers by URL and action; each queue's last answer repeats.
type Answer = { status: number; body: unknown } | 'network';
let answers: Record<'plan' | 'start' | 'confirm' | 'patch', Answer[]>;
const okAnswer = (data: unknown): Answer => ({
  status: 200,
  body: { ok: true, data },
});
const refusal = (message: string, status = 409): Answer => ({
  status,
  body: { ok: false, error: { message, code: 'conflict' } },
});
const fetchMock = vi.fn();

function next(queue: Answer[]): Answer {
  const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
  return answer;
}

function bodies(action: string) {
  return fetchMock.mock.calls
    .map(([, init]) => (init as RequestInit | undefined)?.body)
    .filter((body): body is string => typeof body === 'string')
    .map((body) => JSON.parse(body) as Record<string, unknown>)
    .filter((body) => body.action === action);
}
function patches() {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')
    .map(([url]) => url as string);
}

beforeEach(() => {
  answers = {
    plan: [okAnswer(plan())],
    start: [okAnswer(ticket())],
    confirm: [okAnswer({ receipt: receipt(), resumeFailures: [] })],
    patch: [okAnswer({})],
  };
  fetchMock.mockReset();
  refresh.mockReset();
  fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const action =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { action?: string }).action : '';
    const queue =
      method === 'PATCH'
        ? answers.patch
        : method === 'GET'
          ? answers.plan
          : action === 'start'
            ? answers.start
            : answers.confirm;
    const answer = next(queue);
    if (answer === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
  });
  vi.stubGlobal('fetch', fetchMock);
  window.sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show(initialPlan: StartingStockPlan = plan()) {
  return render(
    <ConfirmDialogProvider>
      <StartingStockForm cameraId={cameraId} initialPlan={initialPlan} />
    </ConfirmDialogProvider>,
  );
}

async function startCounting(initialPlan?: StartingStockPlan) {
  const view = show(initialPlan);
  fireEvent.click(screen.getByRole('button', { name: 'Pause camera and start counting' }));
  await screen.findByLabelText('Soap');
  return view;
}

async function confirmDialog(label: string) {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: label }));
}

describe('before the count', () => {
  it('names each blocker with its next step and never pauses or starts anything', () => {
    show(
      plan({
        state: 'blocked',
        blockers: [
          {
            code: 'no_area',
            message: 'Draw the area the camera watches first.',
            action: { label: 'Edit watched area', href: '/camera/connect' },
          },
          {
            code: 'too_many_items',
            message:
              'Pantry has more than 500 products. Counting here works for rooms with up to 500.',
            action: { label: 'Move products to another room', href: '/locations' },
          },
        ],
      }),
    );
    expect(screen.getByText('Draw the area the camera watches first.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Edit watched area' })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
    expect(screen.getByText(/more than 500 products/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Move products to another room' })).toHaveAttribute(
      'href',
      '/locations',
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks before discarding open readings, then starts with discard_waiting', async () => {
    show(
      plan({
        state: 'needs_discard',
        waiting: {
          total: 3,
          inReviewList: 1,
          older: 1,
          processing: 1,
          rows: [
            { id: soap, when: '2 minutes ago', kind: 'processing' },
            { id: rice, when: '30 minutes ago', kind: 'in_review_list' },
            { id: tea, when: '3 days ago', kind: 'older' },
          ],
          reviewHref: `/inventory/review?camera=${cameraId}`,
        },
      }),
    );
    expect(
      screen.getByRole('heading', {
        name: '3 camera readings for Pantry are still open. Your count will replace them.',
      }),
    ).toBeVisible();
    expect(
      screen.getByText('The camera stops watching while you count and starts again when you save.'),
    ).toBeVisible();
    expect(screen.getByText('2 minutes ago · Still being processed')).toBeVisible();
    expect(screen.getByText('30 minutes ago · In your review list')).toBeVisible();
    expect(screen.getByText("3 days ago · Older reading that can't be shown")).toBeVisible();
    expect(screen.getByRole('link', { name: 'Review them first' })).toHaveAttribute(
      'href',
      `/inventory/review?camera=${cameraId}`,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Discard them and start counting' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Discard 3 camera readings?')).toBeVisible();
    expect(bodies('start')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies('start')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Discard them and start counting' }));
    await confirmDialog('Discard and count');
    await screen.findByLabelText('Soap');
    expect(bodies('start')).toEqual([
      { action: 'start', camera_id: cameraId, discard_waiting: true },
    ]);
  });

  it('hides Review them first when no reading is in the review list', () => {
    show(
      plan({
        state: 'needs_discard',
        waiting: {
          total: 1,
          inReviewList: 0,
          older: 1,
          processing: 0,
          rows: [{ id: tea, when: '3 days ago', kind: 'older' }],
          reviewHref: `/inventory/review?camera=${cameraId}`,
        },
      }),
    );
    expect(
      screen.getByRole('heading', {
        name: '1 camera reading for Pantry is still open. Your count will replace it.',
      }),
    ).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Review them first' })).toBeNull();
  });

  it('opens the whole review list when the readings are not all this camera’s', () => {
    show(
      plan({
        state: 'needs_discard',
        waiting: {
          total: 1,
          inReviewList: 1,
          older: 0,
          processing: 0,
          rows: [{ id: tea, when: '3 days ago', kind: 'in_review_list' }],
          reviewHref: '/inventory/review',
        },
      }),
    );
    expect(screen.getByRole('link', { name: 'Review them first' })).toHaveAttribute(
      'href',
      '/inventory/review',
    );
  });

  it('warns that a new count turns automatic counting off, and says when all cameras stop', () => {
    show(plan({ policyWarning: true, cameras: { count: 2, activeCount: 1, pausedIds: [] } }));
    expect(screen.getByText(/turns automatic counting off/)).toBeVisible();
    expect(
      screen.getByText('All 2 cameras in Pantry stop watching while you count.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Pause camera and start counting' })).toBeVisible();
  });

  it('warns about automatic counting before discarding readings too', () => {
    show(
      plan({
        state: 'needs_discard',
        policyWarning: true,
        waiting: {
          total: 1,
          inReviewList: 0,
          older: 1,
          processing: 0,
          rows: [{ id: tea, when: '3 days ago', kind: 'older' }],
          reviewHref: `/inventory/review?camera=${cameraId}`,
        },
      }),
    );
    expect(screen.getByText(/turns automatic counting off/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Discard them and start counting' })).toBeVisible();
  });

  it('never promises an already-paused camera starts again, and offers to start it', async () => {
    answers.plan = [okAnswer(plan())];
    show(plan({ cameras: { count: 1, activeCount: 0, pausedIds: [cameraId] } }));
    expect(screen.getByText('The camera is already paused.')).toBeVisible();
    expect(screen.queryByText(/starts again when you save/)).toBeNull();
    expect(screen.getByText('The camera is paused.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Start counting' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Start the camera' }));
    await waitFor(() => expect(patches()).toEqual([`/api/cameras/${cameraId}`]));
    expect(
      await screen.findByRole('button', { name: 'Pause camera and start counting' }),
    ).toBeVisible();
  });

  it.each([
    ['records the OK, then starts it', true],
    ['keeps it paused when the person cancels the notice', false],
  ])(
    'asks for the clip OK when the camera is refused for lacking one: %s',
    async (_case, accept) => {
      answers.patch = [
        {
          status: 409,
          body: {
            ok: false,
            error: {
              message:
                'Confirm how camera clips are used before resuming this camera. Open Cameras and press Resume monitoring.',
              code: 'clip_consent_required',
            },
          },
        },
        okAnswer({}),
      ];
      answers.confirm = [okAnswer({})];
      show(plan({ cameras: { count: 1, activeCount: 0, pausedIds: [cameraId] } }));
      fireEvent.click(screen.getByRole('button', { name: 'Start the camera' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('Send camera clips to identify products?')).toBeVisible();
      fireEvent.click(
        within(dialog).getByRole('button', { name: accept ? 'Start the camera' : 'Cancel' }),
      );
      const sent = () =>
        fetchMock.mock.calls
          .filter(([, init]) => (init as RequestInit | undefined)?.method)
          .map(([url, init]) => `${(init as RequestInit).method} ${url as string}`);
      if (accept) {
        await waitFor(() =>
          expect(sent()).toEqual([
            `PATCH /api/cameras/${cameraId}`,
            'POST /api/ui/cameras/clip-consent',
            `PATCH /api/cameras/${cameraId}`,
          ]),
        );
      } else {
        expect(
          await screen.findByText('The camera stays paused until its camera notice is confirmed.'),
        ).toBeVisible();
        expect(sent()).toEqual([`PATCH /api/cameras/${cameraId}`]);
      }
    },
  );
});

describe('while counting', () => {
  it('labels each row by its unit and shows the time left', async () => {
    await startCounting();
    expect(bodies('start')).toEqual([
      { action: 'start', camera_id: cameraId, discard_waiting: false },
    ]);
    expect(screen.getByText('Count in boxes')).toBeVisible();
    expect(screen.getByText('Count each one')).toBeVisible();
    expect(screen.getByText('30:00 left')).toHaveClass('pm-pill', 'is-aqua');
  });

  it('warns when less than five minutes are left', async () => {
    answers.start = [okAnswer(ticket({ expires_at: at(4) }))];
    await startCounting();
    expect(screen.getByText('04:00 left')).toHaveClass('pm-pill', 'is-warn');
  });

  it('counts down each second and turns to a warning under five minutes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers.start = [okAnswer(ticket({ expires_at: at(5 + 2 / 60) }))];
    await startCounting();
    expect(screen.getByText('05:02 left')).toHaveClass('is-aqua');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(screen.getByText(/^04:5\d left$/)).toHaveClass('is-warn');
  });

  it('keeps Save disabled while the camera computer has not confirmed the pause', async () => {
    answers.plan = [okAnswer(plan({ pause: 'waiting' }))];
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '1' } });
    expect(
      await screen.findByText('Waiting for the camera to stop (up to two minutes)'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Waiting for the camera to stop…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull();
  });

  it('offers a confirmed Save anyway when the camera computer never confirms', async () => {
    answers.plan = [okAnswer(plan({ pause: 'stuck' }))];
    await startCounting();
    expect(
      await screen.findByText(/Restart ProcureMate on that computer, or save anyway/),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Waiting for the camera to stop…' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Save without the camera confirming?')).toBeVisible();
    expect(bodies('confirm')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save anyway' }));
    await screen.findByRole('heading', { name: 'Starting stock saved' });
    expect(bodies('confirm')).toEqual([
      {
        action: 'confirm',
        ticket_id: ticketId,
        lines: [
          { inventory_item_id: soap, counted_quantity: 3 },
          { inventory_item_id: rice, counted_quantity: 0 },
        ],
        resume: true,
        accept_unconfirmed: true,
      },
    ]);
  });

  it('lets an offline camera computer save, with a warning', async () => {
    answers.plan = [okAnswer(plan({ pause: 'offline' }))];
    await startCounting();
    expect(await screen.findByText('Camera computer offline — you can still save')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '1' } });
    expect(screen.getByRole('button', { name: 'Save counts' })).toBeEnabled();
  });

  it('keeps a product’s recorded count with one tap, and can count it again', async () => {
    await startCounting();
    fireEvent.click(
      screen.getByRole('button', {
        name: "Not on the camera's shelf — keep 4",
      }),
    );
    expect(screen.getByLabelText('Soap')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Count it instead' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Count it instead' }));
    expect(screen.getByLabelText('Soap')).toBeEnabled();
  });

  it('asks before keeping the recorded count for every blank row, then saves with resume', async () => {
    answers.start = [
      okAnswer(
        ticket({
          items: [
            ...ticket().items,
            {
              inventory_item_id: tea,
              display_name: 'Tea',
              unit: null,
              canonical_unit: null,
              quantity_on_hand: 7,
            },
          ],
        }),
      ),
    ];
    await startCounting();
    expect(
      screen.queryByRole('button', {
        name: 'Keep recorded counts for the rest',
      }),
    ).toBeNull();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Keep recorded counts for the rest' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Keep the recorded count for 2 products?')).toBeVisible();
    expect(screen.getByLabelText('Rice')).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep them' }));
    await waitFor(() => expect(screen.getByLabelText('Rice')).toBeDisabled());
    expect(screen.getByLabelText('Tea')).toBeDisabled();
    expect(screen.getByLabelText('Soap')).toHaveValue(3);

    fireEvent.click(screen.getByRole('button', { name: 'Save counts' }));
    await screen.findByRole('heading', { name: 'Starting stock saved' });
    expect(bodies('confirm')).toEqual([
      {
        action: 'confirm',
        ticket_id: ticketId,
        lines: [
          { inventory_item_id: soap, counted_quantity: 3 },
          { inventory_item_id: rice, keep_recorded: true },
          { inventory_item_id: tea, keep_recorded: true },
        ],
        resume: true,
        accept_unconfirmed: false,
      },
    ]);
  });

  it('needs at least one counted product before saving', async () => {
    await startCounting();
    fireEvent.click(
      screen.getByRole('button', {
        name: "Not on the camera's shelf — keep 4",
      }),
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: "Not on the camera's shelf — keep 2",
      }),
    );
    expect(screen.getByRole('button', { name: 'Save counts' })).toBeDisabled();
    expect(screen.getByText(STARTING_STOCK_REFUSALS.countOne)).toBeVisible();
  });

  it('says how many products still need a number', async () => {
    await startCounting();
    expect(
      screen.getByText("2 products still need a number, or tap Not on the camera's shelf."),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    expect(
      screen.getByText("1 product still needs a number, or tap Not on the camera's shelf."),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '1' } });
    expect(screen.queryByText(/still needs? a number/)).toBeNull();
  });

  it('starts the paused cameras again when stopping without saving, and keeps the numbers', async () => {
    answers.start = [okAnswer(ticket({ paused_camera_ids: [cameraId, otherCamera] }))];
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Stop without saving' }));
    await screen.findByRole('button', {
      name: 'Pause camera and start counting',
    });
    expect(patches()).toEqual([`/api/cameras/${cameraId}`, `/api/cameras/${otherCamera}`]);
    fireEvent.click(screen.getByRole('button', { name: 'Pause camera and start counting' }));
    expect(await screen.findByLabelText('Soap')).toHaveValue(3);
  });
});

describe('when the count is interrupted', () => {
  it('keeps typed numbers when time runs out and continues without discarding', async () => {
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '1' } });
    answers.confirm = [refusal(STARTING_STOCK_REFUSALS.expired)];
    fireEvent.click(screen.getByRole('button', { name: 'Save counts' }));
    expect(await screen.findByText(STARTING_STOCK_REFUSALS.expired)).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Continue counting' }));
    expect(await screen.findByLabelText('Soap')).toHaveValue(3);
    expect(screen.getByLabelText('Rice')).toHaveValue(1);
    expect(bodies('start').map((body) => body.discard_waiting)).toEqual([false, false]);
  });

  it('shows Time is up as soon as the countdown reaches zero', async () => {
    answers.start = [okAnswer(ticket({ expires_at: SERVER_NOW }))];
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Pause camera and start counting' }));
    expect(await screen.findByText("Time's up. Your numbers are kept.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Continue counting' })).toBeVisible();
  });

  it('asks about readings that arrived before continuing, and keeps the numbers', async () => {
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '5' } });
    answers.confirm = [refusal(STARTING_STOCK_REFUSALS.stockChanged)];
    fireEvent.click(
      screen.getByRole('button', {
        name: "Not on the camera's shelf — keep 2",
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save counts' }));
    await screen.findByText(STARTING_STOCK_REFUSALS.stockChanged);

    answers.start = [refusal(STARTING_STOCK_REFUSALS.waiting), okAnswer(ticket())];
    answers.plan = [
      okAnswer(
        plan({
          state: 'needs_discard',
          waiting: {
            total: 1,
            inReviewList: 0,
            older: 0,
            processing: 1,
            rows: [{ id: tea, when: '1 minute ago', kind: 'processing' }],
            reviewHref: `/inventory/review?camera=${cameraId}`,
          },
        }),
      ),
    ];
    fireEvent.click(screen.getByRole('button', { name: 'Continue counting' }));
    await screen.findByRole('button', {
      name: 'Discard them and start counting',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Discard them and start counting' }));
    await confirmDialog('Discard and count');
    expect(await screen.findByLabelText('Soap')).toHaveValue(5);
    expect(screen.getByLabelText('Rice')).toBeDisabled();
    expect(bodies('start').map((body) => body.discard_waiting)).toEqual([false, false, true]);
  });

  it('keeps the request when a save answer is lost, and retries exactly it', async () => {
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '0' } });
    answers.confirm = [
      'network',
      okAnswer({ receipt: receipt({ replayed: true }), resumeFailures: [] }),
    ];
    fireEvent.click(screen.getByRole('button', { name: 'Save counts' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The connection was interrupted.');
    expect(screen.getByLabelText('Soap')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop without saving' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry save confirmation' }));
    await screen.findByRole('heading', { name: 'Starting stock saved' });
    const [first, second] = bodies('confirm');
    expect(second).toEqual(first);
  });
});

describe('after saving', () => {
  async function saveWith(answer: Answer) {
    answers.confirm = [answer];
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.click(
      screen.getByRole('button', {
        name: "Not on the camera's shelf — keep 2",
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save counts' }));
    await screen.findByRole('heading', { name: 'Starting stock saved' });
  }

  it('says the camera is watching again and lists what the receipt did', async () => {
    await saveWith(
      okAnswer({
        receipt: receipt({
          kept_count: 1,
          closed_readings: 2,
          pause_unconfirmed: true,
        }),
        resumeFailures: [],
      }),
    );
    expect(screen.getByText('The camera is watching again.')).toBeVisible();
    expect(screen.getByText('1 product kept its recorded count.')).toBeVisible();
    expect(screen.getByText('2 camera readings from while you counted were closed.')).toBeVisible();
    expect(screen.getByText(/Saved before the camera confirmed it stopped/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'See or undo changes in Activity' })).toHaveAttribute(
      'href',
      '/timeline',
    );
    expect(screen.queryByRole('button', { name: 'Start the camera' })).toBeNull();
    expect(bodies('confirm')[0]!.resume).toBe(true);
  });

  it('says a camera that was already paused stays paused, and offers to start it', async () => {
    await saveWith(
      okAnswer({
        receipt: receipt({ paused_camera_ids: [] }),
        resumeFailures: [],
      }),
    );
    expect(screen.getByText('This camera was already paused, so it stays paused.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Start the camera' }));
    expect(await screen.findByText('The camera is watching again.')).toBeVisible();
    expect(patches()).toEqual([`/api/cameras/${cameraId}`]);
  });

  it('offers to start a camera that could not start again', async () => {
    await saveWith(
      okAnswer({
        receipt: receipt({ paused_camera_ids: [cameraId, otherCamera] }),
        resumeFailures: [
          {
            cameraId: otherCamera,
            message: 'The camera could not start again.',
          },
        ],
      }),
    );
    expect(
      screen.getByText(
        'Counts are saved, but the camera could not start again: The camera could not start again.',
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Start the camera' }));
    await screen.findByText('The camera is watching again.');
    expect(patches()).toEqual([`/api/cameras/${otherCamera}`]);
  });

  it('points cameras held for their notice at the Start the camera button, once', async () => {
    await saveWith(
      okAnswer({
        receipt: receipt({ paused_camera_ids: [cameraId, otherCamera] }),
        resumeFailures: [
          { cameraId, message: STARTING_STOCK_NOTICE_NEEDED },
          { cameraId: otherCamera, message: STARTING_STOCK_NOTICE_NEEDED },
        ],
      }),
    );
    expect(
      screen.getByText(
        `Counts are saved, but the camera could not start again: ${STARTING_STOCK_NOTICE_NEEDED}`,
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Open Cameras/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Start the camera' })).toBeVisible();
  });

  it('clears the saved draft', async () => {
    await saveWith(okAnswer({ receipt: receipt(), resumeFailures: [] }));
    expect(window.sessionStorage.getItem(`pm:starting-stock:${cameraId}`)).toBeNull();
  });
});

describe('the draft', () => {
  it('survives the page being opened again', async () => {
    const first = await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '6' } });
    fireEvent.click(
      screen.getByRole('button', {
        name: "Not on the camera's shelf — keep 2",
      }),
    );
    first.unmount();

    await startCounting();
    expect(screen.getByLabelText('Soap')).toHaveValue(6);
    expect(screen.getByLabelText('Rice')).toBeDisabled();
  });

  it('starts empty when storage is unavailable', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '2' } });
    expect(screen.getByLabelText('Soap')).toHaveValue(2);
    getItem.mockRestore();
    setItem.mockRestore();
  });
});

it('never uses the unstyled pm-muted class', async () => {
  const { container } = await startCounting();
  expect(container.querySelector('.pm-muted')).toBeNull();
});

describe('no dead ends', () => {
  function fillAndSave() {
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save counts' }));
  }

  it('says this camera stays paused when the count paused only its neighbours', async () => {
    answers.confirm = [
      okAnswer({ receipt: receipt({ paused_camera_ids: [otherCamera] }), resumeFailures: [] }),
    ];
    await startCounting();
    fillAndSave();
    expect(
      await screen.findByText(
        'This camera was already paused, so it stays paused. The other camera in Pantry is watching again.',
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Start the camera' }));
    await screen.findByText('The camera is watching again.');
    expect(patches()).toEqual([`/api/cameras/${cameraId}`]);
  });

  it('refreshes the page header after a save', async () => {
    await startCounting();
    fillAndSave();
    await screen.findByRole('heading', { name: 'Starting stock saved' });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('can start the cameras again from an interrupted count', async () => {
    await startCounting();
    answers.confirm = [refusal(STARTING_STOCK_REFUSALS.cameraChanged)];
    fillAndSave();
    await screen.findByText(STARTING_STOCK_REFUSALS.cameraChanged);
    fireEvent.click(screen.getByRole('button', { name: 'Stop without saving' }));
    await screen.findByRole('button', { name: 'Pause camera and start counting' });
    expect(patches()).toEqual([`/api/cameras/${cameraId}`]);
  });

  it('offers to start the cameras again when continuing is refused', async () => {
    await startCounting();
    answers.confirm = [refusal(STARTING_STOCK_REFUSALS.expired)];
    fillAndSave();
    await screen.findByText(STARTING_STOCK_REFUSALS.expired);

    answers.start = [refusal('Draw the area the camera watches first.')];
    answers.plan = [
      okAnswer(
        plan({
          state: 'blocked',
          blockers: [
            {
              code: 'no_area',
              message: 'Draw the area the camera watches first.',
              action: { label: 'Edit watched area', href: '/camera/connect' },
            },
          ],
        }),
      ),
    ];
    fireEvent.click(screen.getByRole('button', { name: 'Continue counting' }));
    expect(await screen.findByText('The camera is still paused from your count.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Start the camera again' }));
    await waitFor(() => expect(patches()).toEqual([`/api/cameras/${cameraId}`]));
    await waitFor(() =>
      expect(screen.queryByText('The camera is still paused from your count.')).toBeNull(),
    );
  });

  it('lets the save ask the server when the page cannot check the pause', async () => {
    answers.plan = [{ status: 503, body: { ok: false, error: { message: 'Unavailable' } } }];
    await startCounting();
    expect(
      await screen.findByText(/couldn.t check whether the camera stopped watching/),
    ).toBeVisible();
    answers.confirm = [refusal(STARTING_STOCK_REFUSALS.pauseUnconfirmed)];
    fillAndSave();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      STARTING_STOCK_REFUSALS.pauseUnconfirmed,
    );
  });

  it('brings back a typed number after Count it instead', async () => {
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: "Not on the camera's shelf — keep 4" }));
    fireEvent.click(screen.getByRole('button', { name: 'Count it instead' }));
    expect(screen.getByLabelText('Soap')).toHaveValue(9);
  });

  it('asks for a whole number and never keeps over something typed', async () => {
    await startCounting();
    fireEvent.change(screen.getByLabelText('Soap'), { target: { value: '2.5' } });
    expect(screen.getByText('Enter a whole number, 0 or more.')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Rice'), { target: { value: '1' } });
    expect(screen.getByRole('button', { name: 'Save counts' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Keep recorded counts for the rest' })).toBeNull();
  });

  it('keeps the retry when time runs out after a lost save answer, so a landed save is never counted twice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers.start = [okAnswer(ticket({ expires_at: at(0.1) }))];
    await startCounting();
    answers.confirm = [
      'network',
      okAnswer({ receipt: receipt({ replayed: true }), resumeFailures: [] }),
    ];
    fillAndSave();
    await screen.findByRole('button', { name: 'Retry save confirmation' });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(screen.getByText('00:00 left')).toBeVisible();
    expect(screen.queryByText("Time's up. Your numbers are kept.")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue counting' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry save confirmation' }));
    await screen.findByRole('heading', { name: 'Starting stock saved' });
    const [first, second] = bodies('confirm');
    expect(second).toEqual(first);
    expect(bodies('start')).toHaveLength(1);
  });

  it('opens a new count only once the retry shows the lost save did not land', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answers.start = [okAnswer(ticket({ expires_at: at(0.1) })), okAnswer(ticket())];
    await startCounting();
    answers.confirm = ['network', refusal(STARTING_STOCK_REFUSALS.expired)];
    fillAndSave();
    await screen.findByRole('button', { name: 'Retry save confirmation' });
    await vi.advanceTimersByTimeAsync(7_000);
    fireEvent.click(screen.getByRole('button', { name: 'Retry save confirmation' }));
    expect(await screen.findByText(STARTING_STOCK_REFUSALS.expired)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Continue counting' }));
    expect(await screen.findByLabelText('Soap')).toBeEnabled();
    expect(screen.getByLabelText('Soap')).toHaveValue(3);
    expect(screen.getByRole('button', { name: 'Save counts' })).toBeEnabled();
  });
});

import type { MobileToday } from '@procuremate/shared-types';

import { createAuthMutex } from '../../auth/auth-mutex';
import { createApiClient, type ApiClientDependencies } from '../client';
import { loadNotificationSummary } from '../notifications';
import { loadToday, mobileTodaySchema } from '../today';

const today: MobileToday = {
  generatedAt: '2026-07-31T12:00:00.000Z',
  cards: [
    {
      id: 'review',
      kind: 'review',
      title: '2 detections need review',
      detail: 'Check these before counts change.',
      count: 2,
      tone: 'warn',
      destination: { screen: 'track', filter: 'needs_review' },
    },
  ],
  rooms: [],
};

function dependencies(payload: unknown): ApiClientDependencies {
  return {
    apiBaseUrl: 'https://www.procuremateai.com',
    authStorageMutation: createAuthMutex(),
    createRequestId: () => 'request-id',
    fetch: jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: payload }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200,
      }),
    ),
    isOnline: () => true,
    readAuthorizedSession: () => Promise.resolve({ accessToken: 'access-token', userId: 'user-a' }),
    refreshAuthorizedSession: () =>
      Promise.resolve({ accessToken: 'refreshed-token', userId: 'user-a' }),
  };
}

describe('loadToday', () => {
  it('passes the supplied AbortSignal to the Today client', async () => {
    const signal = new AbortController().signal;
    const get = jest.fn().mockResolvedValue(today);

    await expect(loadToday({ client: { get }, signal })).resolves.toEqual(today);
    expect(get).toHaveBeenCalledWith('/api/mobile/today', mobileTodaySchema, { signal });
  });

  it('validates the existing typed Today envelope without changing server order', async () => {
    const outOfOrder = {
      ...today,
      cards: [
        {
          id: 'buy',
          kind: 'buy',
          title: '1 item to buy',
          detail: 'This item is short across the building.',
          count: 1,
          tone: 'err',
          destination: { screen: 'buy', filter: 'buy' },
        },
        today.cards[0],
      ],
    };
    const client = createApiClient(dependencies(outOfOrder));

    await expect(loadToday({ client })).resolves.toMatchObject({
      cards: [{ kind: 'buy' }, { kind: 'review' }],
    });
  });

  it('rejects a destination that does not match the declared action kind', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [{ ...today.cards[0], destination: { screen: 'receiving' } }],
      }),
    );

    await expect(loadToday({ client })).rejects.toMatchObject({ kind: 'incompatible' });
  });

  it('accepts the exact Receiving card after its native route lands', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [
          {
            id: 'receiving',
            kind: 'receiving',
            title: '1 item in the Receiving queue',
            detail: 'See deliveries waiting for check-in and stock staged in Receiving.',
            count: 1,
            tone: 'neutral',
            destination: { screen: 'receiving' },
          },
        ],
      }),
    );

    await expect(loadToday({ client })).resolves.toMatchObject({
      cards: [{ kind: 'receiving', destination: { screen: 'receiving' } }],
    });
  });

  it('accepts the exact Requests card only after its native route lands', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [
          {
            id: 'request',
            kind: 'request',
            title: '1 open request',
            detail: 'Open requests are waiting for a decision or delivery.',
            count: 1,
            tone: 'neutral',
            destination: { screen: 'requests' },
          },
        ],
      }),
    );

    await expect(loadToday({ client })).resolves.toMatchObject({
      cards: [{ kind: 'request', destination: { screen: 'requests' } }],
    });
  });

  it('accepts the recount card, whose destination is the plan itself', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [
          {
            id: 'recount',
            kind: 'recount',
            title: '2 rooms need a count',
            detail: 'Confirm what is on the shelves before it drifts.',
            count: 2,
            tone: 'neutral',
            destination: { screen: 'recount' },
          },
        ],
      }),
    );

    await expect(loadToday({ client })).resolves.toMatchObject({
      cards: [{ kind: 'recount', count: 2, destination: { screen: 'recount' } }],
    });
  });

  it('rejects a recount card that points anywhere but the recount plan', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [
          {
            id: 'recount',
            kind: 'recount',
            title: '2 rooms need a count',
            detail: 'Confirm what is on the shelves before it drifts.',
            count: 2,
            tone: 'neutral',
            destination: { screen: 'track', filter: 'rooms' },
          },
        ],
      }),
    );

    await expect(loadToday({ client })).rejects.toMatchObject({ kind: 'incompatible' });
  });

  it('rejects another card that borrows the recount destination', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [{ ...today.cards[0], destination: { screen: 'recount' } }],
      }),
    );

    await expect(loadToday({ client })).rejects.toMatchObject({ kind: 'incompatible' });
  });

  it('rejects an unsupported destination instead of falling back to Home', async () => {
    const client = createApiClient(
      dependencies({
        ...today,
        cards: [
          { ...today.cards[0], destination: { screen: 'external', url: 'https://evil.test' } },
        ],
      }),
    );

    await expect(loadToday({ client })).rejects.toMatchObject({ kind: 'incompatible' });
  });
});

describe('loadNotificationSummary', () => {
  it('uses only the already validated bootstrap unread count', () => {
    expect(loadNotificationSummary({ unreadNotifications: 3 })).toEqual({
      unreadCount: 3,
    });
  });

  it('rejects an invalid bootstrap count', () => {
    expect(() => loadNotificationSummary({ unreadNotifications: -1 })).toThrow();
  });
});

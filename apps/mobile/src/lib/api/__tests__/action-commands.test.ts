import {
  approveRecommendation,
  dismissRecommendation,
  markRecommendationPurchased,
} from '../action-commands';

const recommendationId = '11111111-1111-4111-8111-111111111111';

function clientWith(receipt: unknown) {
  return {
    post: jest.fn().mockResolvedValue(receipt),
  };
}

it('sends recommendation decisions to exact encoded mobile routes with a stable request key', async () => {
  const approveClient = clientWith({ accepted: true });
  await expect(
    approveRecommendation(recommendationId, 'approve-stable-1', approveClient),
  ).resolves.toEqual({ accepted: true });
  expect(approveClient.post).toHaveBeenCalledWith(
    `/api/mobile/actions/recommendations/${recommendationId}/accept`,
    {},
    expect.anything(),
    'approve-stable-1',
  );

  const dismissClient = clientWith({ dismissed: true });
  await expect(
    dismissRecommendation(recommendationId, 'dismiss-stable-1', dismissClient),
  ).resolves.toEqual({ dismissed: true });
  expect(dismissClient.post).toHaveBeenCalledWith(
    `/api/mobile/actions/recommendations/${recommendationId}/dismiss`,
    {},
    expect.anything(),
    'dismiss-stable-1',
  );

  const purchaseClient = clientWith({ purchased: true });
  await expect(
    markRecommendationPurchased(recommendationId, 'purchase-stable-1', purchaseClient),
  ).resolves.toEqual({ purchased: true });
  expect(purchaseClient.post).toHaveBeenCalledWith(
    `/api/mobile/actions/recommendations/${recommendationId}/mark-purchased`,
    {},
    expect.anything(),
    'purchase-stable-1',
  );
});

it('uses an exact purchase receipt contract', async () => {
  const client = clientWith({ purchased: true });
  await markRecommendationPurchased(recommendationId, 'purchase-stable-2', client);
  const schema = client.post.mock.calls[0]?.[2];

  expect(schema.safeParse({ purchased: true }).success).toBe(true);
  expect(schema.safeParse({ purchased: true, providerOrderId: 'invented' }).success).toBe(false);
});

it.each(['', 'not-a-uuid', '../other'])(
  'rejects an invalid recommendation identifier: %s',
  async (id) => {
    const client = clientWith({ accepted: true });
    await expect(approveRecommendation(id, 'stable-1', client)).rejects.toThrow();
    expect(client.post).not.toHaveBeenCalled();
  },
);

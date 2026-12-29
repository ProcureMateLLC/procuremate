import assert from 'node:assert/strict';
import test from 'node:test';

import { auditProductQueryContract } from '../audit-product-query-contract.mjs';

const validFamilies = [
  'today',
  'actions',
  'inventory',
  'inventory-item',
  'locations',
  'timeline',
  'reports',
  'requests',
  'request',
  'receiving',
  'receiving-detail',
  'notifications',
  'notification',
  'chat-threads',
  'chat-thread',
  'ai-usage',
  'shopping',
  'item-buying',
  'item-offers',
  'ordering-context',
  'retailer-orders',
];

// The Restock families: Buy again and deals, the item's buying section, the
// live store comparison, and the checkout's ordering context and unconfirmed
// orders. Each is a separate read with its own adapter.
const restockFamilies = [
  'shopping',
  'item-buying',
  'item-offers',
  'ordering-context',
  'retailer-orders',
];

const adapterCallsByFamily = {
  today: 'loadToday({ signal })',
  actions: 'loadActions({ signal })',
  inventory: 'loadInventory({ signal })',
  'inventory-item': 'loadItemDetail(itemId, { signal })',
  locations: 'loadLocations({ signal })',
  timeline: 'loadTimeline(filters, { signal })',
  reports: 'loadReports({ signal })',
  requests: 'loadRequests({ signal })',
  request: 'loadRequestDetail(requestId, { signal })',
  receiving: 'loadReceiving({ signal })',
  'receiving-detail': 'loadReceivingDetail(receivingId, { signal })',
  notifications: 'loadNotifications({ signal })',
  notification: 'loadNotificationDetail(notificationId, { signal })',
  'chat-threads': 'loadChatThreads({ signal })',
  'chat-thread': 'loadChatThread(threadId, { signal })',
  'ai-usage': 'loadAiUsage({ signal })',
  shopping: 'loadShopping({ signal })',
  'item-buying': 'loadItemBuying(itemId, { signal })',
  'item-offers': 'loadItemOffers(itemId, { signal })',
  'ordering-context': 'loadOrderingContext({ signal })',
  'retailer-orders': 'loadRetailerOrders({ signal })',
};

const adapterModulesByFamily = {
  today: '../../lib/api/today',
  actions: '../../lib/api/actions',
  inventory: '../../lib/api/inventory',
  'inventory-item': '../../lib/api/inventory',
  locations: '../../lib/api/locations',
  timeline: '../../lib/api/timeline',
  reports: '../../lib/api/reports',
  requests: '../../lib/api/requests',
  request: '../../lib/api/requests',
  receiving: '../../lib/api/receiving',
  'receiving-detail': '../../lib/api/receiving',
  notifications: '../../lib/api/notifications',
  notification: '../../lib/api/notifications',
  'chat-threads': '../../lib/api/chat',
  'chat-thread': '../../lib/api/chat',
  'ai-usage': '../../lib/api/ai-usage',
  shopping: '../../lib/api/shopping',
  'item-buying': '../../lib/api/buying',
  'item-offers': '../../lib/api/buying',
  'ordering-context': '../../lib/api/ordering',
  'retailer-orders': '../../lib/api/ordering',
};

test('binds AI usage to the canonical adapter with query cancellation forwarding', () => {
  const result = runWithProvider(query('ai-usage'), { requiredFamilies: ['ai-usage'] });
  assert.deepEqual(result, { diagnostics: [], families: ['ai-usage'], ok: true });

  expectFailure(
    `import { loadAiUsage } from '../../parallel/lib/api/ai-usage';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, 'ai-usage'
       ),
       queryFn: ({ signal }) => loadAiUsage({ signal }),
     });`,
    /adapter must be the canonical loadAiUsage import/,
    { requiredFamilies: ['ai-usage'] },
  );
});

function query(resource, extra = '') {
  const adapter = adapterCallsByFamily[resource]?.match(/^\w+/)?.[0];
  const adapterImport = `import { ${adapter} } from '${adapterModulesByFamily[resource]}';`;
  return `
    ${adapterImport}
    useQuery({
      queryKey: mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        '${resource}'${extra},
      ),
      queryFn: ({ signal }) => ${adapterCallsByFamily[resource] ?? 'loadUnexpected({ signal })'},
    });
  `;
}

function runWithProvider(source, options = {}) {
  return auditProductQueryContract(
    [
      { filePath: options.filePath ?? '/repo/apps/mobile/src/example.tsx', source },
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: `import { mobileProductQueryRootKey } from '../lib/query/query-key';
                 queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
                 queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
      },
    ],
    { requiredFamilies: options.requiredFamilies ?? [] },
  );
}

function run(source, options = {}) {
  return auditProductQueryContract(
    [{ filePath: options.filePath ?? '/repo/apps/mobile/src/example.tsx', source }],
    { requiredFamilies: options.requiredFamilies ?? [] },
  );
}

function expectFailure(source, pattern, options) {
  const result = run(source, options);
  assert.equal(result.ok, false);
  assert.match(result.diagnostics.join('\n'), pattern);
}

test('accepts literal identity scope, signal forwarding, all product families, and exact purge', () => {
  const queries = validFamilies.map((family) => query(family)).join('\n');
  const providerPurge = `
    import { mobileProductQueryRootKey } from '../lib/query/query-key';
    queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
    queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });
  `;
  const result = auditProductQueryContract(
    [
      { filePath: '/repo/apps/mobile/src/example.tsx', source: queries },
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: providerPurge,
      },
    ],
    { requiredFamilies: validFamilies },
  );

  assert.deepEqual(result, { diagnostics: [], families: validFamilies, ok: true });
});

test('rejects a raw query-key array', () => {
  expectFailure(
    `useQuery({ queryKey: ['mobile', 'product'], queryFn: ({ signal }) => load({ signal }) });`,
    /queryKey must be a direct mobileProductQueryKey call/,
  );
});

test('rejects an opaque scope alias', () => {
  expectFailure(
    `const scope = getScope();
     ${query('today').replace('{ userId: bootstrap.user.id, organizationId: bootstrap.organization.id }', 'scope')}`,
    /first argument must be the exact bootstrap identity literal/,
  );
});

test('rejects an unscoped invalidation', () => {
  expectFailure(
    `queryClient.invalidateQueries({ queryKey: ['inventory'] });`,
    /invalidateQueries must use a direct scoped mobileProductQueryKey/,
  );
});

test('accepts positional cache APIs only with the direct scoped key factory', () => {
  const accepted = runWithProvider(
    `queryClient.getQueryData(mobileProductQueryKey(
       { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
       'notifications'
     ));
     queryClient.setQueryData(mobileProductQueryKey(
       { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
       'notifications'
     ), page);`,
    { requiredFamilies: ['notifications'] },
  );
  assert.equal(accepted.ok, true, accepted.diagnostics.join('\n'));

  expectFailure(
    `queryClient.getQueryData(['mobile', 'product']);`,
    /getQueryData must use a direct scoped mobileProductQueryKey/,
  );
});

test('rejects a direct adapter query function', () => {
  expectFailure(
    `useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, 'today'
       ),
       queryFn: loadToday,
     });`,
    /queryFn must be an arrow that destructures signal/,
  );
});

test('rejects a query function that does not pass the signal', () => {
  expectFailure(
    `import { loadToday } from '../../lib/api/today';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, 'today'
       ),
       queryFn: ({ signal }) => loadToday(),
     });`,
    /queryFn must pass \{ signal \} to its adapter/,
  );
});

test('rejects a decoy signal object that is not an adapter-call argument', () => {
  expectFailure(
    `import { loadToday } from '../../lib/api/today';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, 'today'
       ),
       queryFn: ({ signal }) => {
         trackRequest({ signal });
         return loadToday();
       },
     });`,
    /queryFn must pass \{ signal \} to its adapter/,
    { requiredFamilies: ['today'] },
  );
});

test('rejects a returned wrapper whose signal belongs to the wrapper instead of the adapter', () => {
  expectFailure(
    `import { loadToday } from '../../lib/api/today';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, 'today'
       ),
       queryFn: ({ signal }) => trackRequest(loadToday(), { signal }),
     });`,
    /queryFn must pass \{ signal \} to its adapter and return that exact adapter call directly/,
    { requiredFamilies: ['today'] },
  );
});

test('binds each Argus family to its exact adapter and forwards cancellation', () => {
  const result = runWithProvider(
    `${query('chat-threads')}
     ${query('chat-thread', ', threadId')}`,
    { requiredFamilies: ['chat-threads', 'chat-thread'] },
  );

  assert.deepEqual(result, {
    diagnostics: [],
    families: ['chat-threads', 'chat-thread'],
    ok: true,
  });
});

test('rejects swapped Argus list and detail adapters', () => {
  for (const [family, call] of [
    ['chat-threads', 'loadChatThread(threadId, { signal })'],
    ['chat-thread', 'loadChatThreads({ signal })'],
  ]) {
    expectFailure(
      `import { loadChatThread, loadChatThreads } from '../../lib/api/chat';
       useQuery({
         queryKey: mobileProductQueryKey(
           { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, '${family}'
         ),
         queryFn: ({ signal }) => ${call},
       });`,
      /return that exact adapter call directly/,
      { requiredFamilies: [family] },
    );
  }
});

test('rejects an Argus adapter imported from a parallel module', () => {
  expectFailure(
    `import { loadChatThreads } from '../../parallel/lib/api/chat';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, 'chat-threads'
       ),
       queryFn: ({ signal }) => loadChatThreads({ signal }),
     });`,
    /adapter must be the canonical loadChatThreads import/,
    { requiredFamilies: ['chat-threads'] },
  );
});

test('rejects every product query adapter imported from a parallel module', () => {
  for (const family of validFamilies) {
    const adapterCall = adapterCallsByFamily[family];
    const adapter = adapterCall.match(/^\w+/)?.[0];
    expectFailure(
      `import { ${adapter} } from '../../parallel/lib/api/${family}';
       useQuery({
         queryKey: mobileProductQueryKey(
           { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, '${family}'
         ),
         queryFn: ({ signal }) => ${adapterCall},
       });`,
      new RegExp(`adapter must be the canonical ${adapter} import`),
      { requiredFamilies: [family] },
    );
  }
});

test('rejects a locally shadowed Argus adapter with the expected name', () => {
  expectFailure(
    `const loadChatThreads = ({ signal }) => loadUnscopedHistory(signal);
     ${query('chat-threads')}`,
    /adapter must be the imported loadChatThreads binding/,
    { requiredFamilies: ['chat-threads'] },
  );
});

test('binds each Restock family to its exact adapter and forwards cancellation', () => {
  const result = runWithProvider(
    `${query('shopping')}
     ${query('item-buying', ', itemId')}
     ${query('item-offers', ', itemId')}
     ${query('ordering-context')}
     ${query('retailer-orders')}`,
    { requiredFamilies: restockFamilies },
  );

  assert.deepEqual(result, { diagnostics: [], families: restockFamilies, ok: true });
});

test('rejects swapped Restock adapters that share a module', () => {
  // Both pairs share a module and a call shape, so only the family binding
  // tells a buying read from a metered live-offer read (or the checkout
  // context from the unconfirmed orders).
  for (const [family, adapters, adapterModule, call] of [
    ['item-buying', 'loadItemBuying, loadItemOffers', '../../lib/api/buying', 'loadItemOffers'],
    ['item-offers', 'loadItemBuying, loadItemOffers', '../../lib/api/buying', 'loadItemBuying'],
    [
      'ordering-context',
      'loadOrderingContext, loadRetailerOrders',
      '../../lib/api/ordering',
      'loadRetailerOrders',
    ],
    [
      'retailer-orders',
      'loadOrderingContext, loadRetailerOrders',
      '../../lib/api/ordering',
      'loadOrderingContext',
    ],
  ]) {
    const argument = family.startsWith('item-') ? 'itemId, { signal }' : '{ signal }';
    expectFailure(
      `import { ${adapters} } from '${adapterModule}';
       useQuery({
         queryKey: mobileProductQueryKey(
           { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, '${family}'
         ),
         queryFn: ({ signal }) => ${call}(${argument}),
       });`,
      /return that exact adapter call directly/,
      { requiredFamilies: [family] },
    );
  }
});

test('requires every Restock family in the default production contract', () => {
  const result = auditProductQueryContract([
    {
      filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
      source: `import { mobileProductQueryRootKey } from '../lib/query/query-key';
               queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
               queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
    },
  ]);
  const prefix = 'missing product query families: ';
  const missing = result.diagnostics.find((diagnostic) => diagnostic.startsWith(prefix));
  const required = missing?.slice(prefix.length).split(', ') ?? [];

  for (const family of restockFamilies) {
    assert.ok(required.includes(family), `${family} is not a required product query family`);
  }
});

test('requires the camera card extras and binds them to their own adapter', () => {
  const defaults = auditProductQueryContract([
    {
      filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
      source: `import { mobileProductQueryRootKey } from '../lib/query/query-key';
               queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
               queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
    },
  ]);
  const prefix = 'missing product query families: ';
  const missing = defaults.diagnostics.find((diagnostic) => diagnostic.startsWith(prefix));
  assert.ok(missing?.slice(prefix.length).split(', ').includes('review-extras'));

  const bound = runWithProvider(
    `import { loadReviewExtras } from '../../lib/api/review';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
         'review-extras', item.id,
       ),
       queryFn: ({ signal }) => loadReviewExtras(item.id, { signal }),
     });`,
    { requiredFamilies: ['review-extras'] },
  );
  assert.deepEqual(bound, { diagnostics: [], families: ['review-extras'], ok: true });

  // The card's own record read is another family's adapter, never this one's.
  expectFailure(
    `import { loadReviewItem } from '../../lib/api/review';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
         'review-extras', item.id,
       ),
       queryFn: ({ signal }) => loadReviewItem('inference_result', item.id, { signal }),
     });`,
    /queryFn adapter must be the canonical loadReviewExtras import/,
    { requiredFamilies: ['review-extras'] },
  );
});

test('accepts one immutable exact bootstrap scope alias', () => {
  const result = runWithProvider(
    `import { loadRequests } from '../../lib/api/requests';
     const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     useQuery({
       queryKey: mobileProductQueryKey(scope, 'requests'),
       queryFn: ({ signal }) => loadRequests({ signal }),
     });`,
    { requiredFamilies: ['requests'] },
  );

  assert.equal(result.ok, true, result.diagnostics.join('\n'));
});

test('rejects mutable, widened, shadowed, and modified scope aliases', () => {
  for (const source of [
    `let scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     ${query('requests').replace('{ userId: bootstrap.user.id, organizationId: bootstrap.organization.id }', 'scope')}`,
    `const scope = { ...bootstrap, userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     ${query('requests').replace('{ userId: bootstrap.user.id, organizationId: bootstrap.organization.id }', 'scope')}`,
    `const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     scope.userId = otherUser.id;
     ${query('requests').replace('{ userId: bootstrap.user.id, organizationId: bootstrap.organization.id }', 'scope')}`,
    `const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     {
       const scope = otherScope;
       ${query('requests').replace('{ userId: bootstrap.user.id, organizationId: bootstrap.organization.id }', 'scope')}
     }`,
  ]) {
    expectFailure(source, /first argument must be the exact bootstrap identity/);
  }
});

test('accepts the exact Today snapshot query but no general adapter wrapper', () => {
  const source = `
    import { loadToday as loadTodayFromApi } from '../../lib/api/today';
    function LiveHomeScreen({ loadToday = (options) => loadTodayFromApi(options) }) {
      const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
      return useQuery({
        queryKey: mobileProductQueryKey(scope, 'today'),
        queryFn: async ({ signal }) => {
          try {
            const today = await loadToday({ signal });
            return { source: 'live', today };
          } catch (error) {
            return readSnapshot(scope, error);
          }
        },
      });
    }
  `;
  const accepted = runWithProvider(source, {
    filePath: '/repo/apps/mobile/src/features/home/home-screen.tsx',
    requiredFamilies: ['today'],
  });
  assert.equal(accepted.ok, true, accepted.diagnostics.join('\n'));

  const rejected = runWithProvider(source, {
    filePath: '/repo/apps/mobile/src/features/other/other-screen.tsx',
    requiredFamilies: ['today'],
  });
  assert.equal(rejected.ok, false);
  assert.match(
    rejected.diagnostics.join('\n'),
    /return that exact adapter call directly|adapter must be the imported loadToday binding|adapter must be the canonical loadToday import/,
  );
});

test('rejects a Home snapshot default adapter imported from a parallel module', () => {
  const source = `
    import { loadToday as loadTodayFromApi } from '../../parallel/lib/api/today';
    function LiveHomeScreen({ loadToday = (options) => loadTodayFromApi(options) }) {
      const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
      return useQuery({
        queryKey: mobileProductQueryKey(scope, 'today'),
        queryFn: async ({ signal }) => {
          try {
            const today = await loadToday({ signal });
            return { source: 'live', today };
          } catch (error) {
            return readSnapshot(scope, error);
          }
        },
      });
    }
  `;

  expectFailure(source, /must default to the canonical loadToday import/, {
    filePath: '/repo/apps/mobile/src/features/home/home-screen.tsx',
    requiredFamilies: ['today'],
  });
});

test('rejects a Today snapshot adapter call that does not receive the query signal', () => {
  expectFailure(
    `import { loadToday } from '../../lib/api/today';
     const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     useQuery({
       queryKey: mobileProductQueryKey(scope, 'today'),
       queryFn: async ({ signal }) => {
         const today = await loadToday();
         return { source: 'live', today, signal };
       },
     });`,
    /pass \{ signal \} to its adapter/,
    {
      filePath: '/repo/apps/mobile/src/features/home/home-screen.tsx',
      requiredFamilies: ['today'],
    },
  );
});

test('accepts only the canonical pure invalidation builder and its mapped cache calls', () => {
  const invalidationSource = `
    export function mobileInvalidationPlan(scope, action) {
      return invalidationFamilies[action].map((segment) => mobileProductQueryKey(scope, segment));
    }
  `;
  const consumerSource = `
    import { mobileInvalidationPlan } from '../../lib/query/invalidation';
    const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
    mobileInvalidationPlan(scope, 'recommendation').map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    );
  `;
  const result = auditProductQueryContract(
    [
      {
        filePath: '/repo/apps/mobile/src/lib/query/invalidation.ts',
        source: invalidationSource,
      },
      { filePath: '/repo/apps/mobile/src/features/buy/buy-screen.tsx', source: consumerSource },
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: `import { mobileProductQueryRootKey } from '../lib/query/query-key';
                 queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
                 queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
      },
    ],
    { requiredFamilies: [] },
  );

  assert.equal(result.ok, true, result.diagnostics.join('\n'));
});

test('accepts an explicit mapped plan key property', () => {
  const result = runWithProvider(
    `import { mobileInvalidationPlan } from '../../lib/query/invalidation';
     const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     mobileInvalidationPlan(scope, 'inventory').map((queryKey) =>
       queryClient.invalidateQueries({ queryKey: queryKey }),
     );`,
  );

  assert.equal(result.ok, true, result.diagnostics.join('\n'));
});

// A helper component that refreshes a family cannot take the scope as a prop:
// the audit only trusts a scope it can see built from `bootstrap` in the same
// file. Track's needs-review forward once failed this exact way. Building the
// literal inline where the plan is called is the approved shape.
test('rejects a mapped plan scoped by a component prop but accepts the inline literal', () => {
  const planCall = `
    useEffect(() => {
      void Promise.all(
        mobileInvalidationPlan(SCOPE, 'review').map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    }, [queryClient]);`;

  expectFailure(
    `import { mobileInvalidationPlan } from '../../lib/query/invalidation';
     function ReviewForward({ scope }) {
       ${planCall.replace('SCOPE', 'scope')}
     }`,
    /invalidateQueries must use a direct scoped mobileProductQueryKey/,
  );

  const result = runWithProvider(
    `import { mobileInvalidationPlan } from '../../lib/query/invalidation';
     function ReviewForward({ bootstrap }) {
       ${planCall.replace(
         'SCOPE',
         '{ userId: bootstrap.user.id, organizationId: bootstrap.organization.id }',
       )}
     }`,
  );

  assert.equal(result.ok, true, result.diagnostics.join('\n'));
});

test('rejects a locally shadowed invalidation plan that emits arbitrary keys', () => {
  expectFailure(
    `const mobileInvalidationPlan = () => [['mobile', 'product']];
     const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     mobileInvalidationPlan(scope, 'inventory').map((queryKey) =>
       queryClient.invalidateQueries({ queryKey }),
     );`,
    /direct scoped mobileProductQueryKey/,
  );
});

test('rejects an invalidation plan imported from a parallel module', () => {
  expectFailure(
    `import { mobileInvalidationPlan } from '../../parallel/lib/query/invalidation';
     const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
     mobileInvalidationPlan(scope, 'inventory').map((queryKey) =>
       queryClient.invalidateQueries({ queryKey }),
     );`,
    /direct scoped mobileProductQueryKey/,
  );
});

test('rejects arbitrary dynamic key builders and unrelated mapped cache variables', () => {
  for (const source of [
    `function otherPlan(scope, family) {
       return mobileProductQueryKey(scope, family);
     }`,
    `const keys = getKeys();
     keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }));`,
  ]) {
    expectFailure(source, /must be a string literal|direct scoped mobileProductQueryKey/);
  }
});

test('rejects a dynamic product resource family', () => {
  expectFailure(
    `const resource = 'today';
     useQuery({
       queryKey: mobileProductQueryKey(
         { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }, resource
       ),
       queryFn: ({ signal }) => loadToday({ signal }),
     });`,
    /resource family must be a string literal/,
  );
});

test('rejects root-key access outside the exact provider purge', () => {
  expectFailure(
    `queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
    /root query key is allowed only for the provider cancel-then-remove purge/,
  );
});

test('rejects a missing provider root purge', () => {
  const result = auditProductQueryContract(
    [
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: `const providerHasNoRootPurge = true;`,
      },
    ],
    { requiredFamilies: [] },
  );

  assert.equal(result.ok, false);
  assert.match(result.diagnostics.join('\n'), /exactly cancelQueries then removeQueries/);
});

test('rejects extra or reversed provider root operations', () => {
  for (const source of [
    `queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
     queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });
     queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
    `queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });
     queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });`,
  ]) {
    const result = auditProductQueryContract(
      [
        {
          filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
          source,
        },
      ],
      { requiredFamilies: [] },
    );
    assert.equal(result.ok, false);
    assert.match(result.diagnostics.join('\n'), /exactly cancelQueries then removeQueries/);
  }
});

test('rejects every non-cache root-key use even when the exact provider purge exists', () => {
  const result = auditProductQueryContract(
    [
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: `queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
                 queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
      },
      {
        filePath: '/repo/apps/mobile/src/example.tsx',
        source: `const unrelatedOptions = { queryKey: mobileProductQueryRootKey };`,
      },
    ],
    { requiredFamilies: [] },
  );

  assert.equal(result.ok, false);
  assert.match(
    result.diagnostics.join('\n'),
    /root query key is allowed only for the provider cancel-then-remove purge/,
  );
});

test('rejects a provider-local shadow of the canonical root key', () => {
  const result = auditProductQueryContract(
    [
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: `const mobileProductQueryRootKey = ['wrong'];
                 queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
                 queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
      },
    ],
    { requiredFamilies: [] },
  );

  assert.equal(result.ok, false);
  assert.match(result.diagnostics.join('\n'), /must import mobileProductQueryRootKey from/);
});

test('rejects a provider root key imported from the wrong module', () => {
  const result = auditProductQueryContract(
    [
      {
        filePath: '/repo/apps/mobile/src/providers/session-bootstrap-provider.tsx',
        source: `import { mobileProductQueryRootKey } from '../lib/query/not-the-query-key';
                 queryClient.cancelQueries({ queryKey: mobileProductQueryRootKey });
                 queryClient.removeQueries({ queryKey: mobileProductQueryRootKey });`,
      },
    ],
    { requiredFamilies: [] },
  );

  assert.equal(result.ok, false);
  assert.match(result.diagnostics.join('\n'), /must import mobileProductQueryRootKey from/);
});

test('rejects missing and unexpected product families', () => {
  const result = auditProductQueryContract(
    [{ filePath: '/repo/apps/mobile/src/example.tsx', source: query('unexpected') }],
    { requiredFamilies: validFamilies },
  );
  assert.equal(result.ok, false);
  assert.match(result.diagnostics.join('\n'), /missing product query families: today/);
  assert.match(result.diagnostics.join('\n'), /unexpected product query families: unexpected/);
});

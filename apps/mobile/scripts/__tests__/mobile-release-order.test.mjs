import assert from 'node:assert/strict';
import test from 'node:test';

import { findSupersedingRelease } from '../find-superseding-release.mjs';

const input = {
  repository: 'ProcureMateLLC/procuremate',
  runNumber: 40,
  runId: 400,
  runAttempt: 1,
  token: 'token',
};

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('finds successful publication coverage from a completed higher automatic release', async () => {
  const calls = [];
  const superseding = await findSupersedingRelease(input, async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/workflows/')) {
      return response({
        workflow_runs: [
          {
            id: 43,
            run_number: 43,
            event: 'push',
            display_title: 'Automatic mobile store release',
            status: 'completed',
          },
          {
            id: 42,
            run_number: 42,
            event: 'workflow_dispatch',
            display_title: 'Mobile build validation',
            status: 'completed',
          },
        ],
      });
    }
    return response({
      jobs: [
        {
          name: 'Publish iOS to TestFlight',
          conclusion: 'success',
        },
        {
          name: 'Publish Android to Play Internal',
          conclusion: 'success',
        },
      ],
    });
  });
  assert.deepEqual(superseding, { ios: 43, android: 43, iosUpload: null });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ options }) => options.method === 'GET'));
  assert.ok(calls.every(({ options }) => options.redirect === 'error'));
  assert.ok(calls.every(({ options }) => options.headers.Authorization === 'Bearer token'));
  assert.match(calls[1].url, /\/jobs\?filter=all&per_page=100$/);
});

test('ignores validation, unfinished, skipped, and failed publications', async () => {
  const superseding = await findSupersedingRelease(input, async (url) => {
    if (url.includes('/workflows/')) {
      return response({
        workflow_runs: [
          {
            id: 44,
            run_number: 44,
            event: 'workflow_dispatch',
            display_title: 'Mobile build validation',
            status: 'completed',
          },
          {
            id: 43,
            run_number: 43,
            event: 'push',
            display_title: 'Automatic mobile store release',
            status: 'completed',
          },
          {
            id: 42,
            run_number: 42,
            event: 'push',
            display_title: 'Automatic mobile store release',
            status: 'in_progress',
          },
        ],
      });
    }
    return response({
      jobs: [
        {
          name: 'Publish iOS to TestFlight',
          conclusion: 'failure',
        },
        {
          name: 'Publish Android to Play Internal',
          conclusion: 'failure',
        },
      ],
    });
  });
  assert.deepEqual(superseding, { ios: null, android: null, iosUpload: null });
});

test('tracks manual store publication coverage independently by platform', async () => {
  const superseding = await findSupersedingRelease(input, async (url) => {
    if (url.includes('/workflows/')) {
      return response({
        workflow_runs: [
          {
            id: 42,
            run_number: 42,
            event: 'workflow_dispatch',
            display_title: 'Manual mobile store release',
            status: 'completed',
          },
          {
            id: 41,
            run_number: 41,
            event: 'workflow_dispatch',
            display_title: 'Manual mobile store release',
            status: 'completed',
          },
        ],
      });
    }
    if (url.includes('/runs/42/')) {
      return response({
        jobs: [
          {
            name: 'Publish iOS to TestFlight',
            conclusion: 'success',
          },
          {
            name: 'Publish Android to Play Internal',
            conclusion: 'failure',
          },
        ],
      });
    }
    return response({
      jobs: [
        {
          name: 'Publish Android to Play Internal',
          conclusion: 'success',
        },
      ],
    });
  });
  assert.deepEqual(superseding, { ios: 42, android: 41, iosUpload: null });
});

test('keeps successful publication coverage from an earlier rerun attempt', async () => {
  const superseding = await findSupersedingRelease(input, async (url) => {
    if (url.includes('/workflows/')) {
      return response({
        workflow_runs: [
          {
            id: 43,
            run_number: 43,
            event: 'push',
            display_title: 'Automatic mobile store release',
            status: 'completed',
          },
        ],
      });
    }
    assert.match(url, /filter=all/);
    return response({
      jobs: [
        { name: 'Publish iOS to TestFlight', conclusion: 'success', run_attempt: 1 },
        { name: 'Publish iOS to TestFlight', conclusion: 'failure', run_attempt: 2 },
      ],
    });
  });
  assert.deepEqual(superseding, { ios: 43, android: null, iosUpload: null });
});

test('reuses publication and upload coverage from earlier attempts of the same run', async () => {
  const superseding = await findSupersedingRelease({ ...input, runAttempt: 2 }, async (url) => {
    if (url.includes('/actions/runs/400/jobs')) {
      return response({
        jobs: [
          { name: 'Upload iOS archive to TestFlight', conclusion: 'success', run_attempt: 1 },
          { name: 'Publish iOS to TestFlight', conclusion: 'success', run_attempt: 1 },
          { name: 'Publish Android to Play Internal', conclusion: 'failure', run_attempt: 1 },
        ],
      });
    }
    return response({ workflow_runs: [] });
  });
  assert.deepEqual(superseding, { ios: 40, android: null, iosUpload: 40 });
});

test('reuses an accepted same-run iOS upload while leaving processing verification owed', async () => {
  const superseding = await findSupersedingRelease({ ...input, runAttempt: 2 }, async (url) => {
    if (url.includes('/actions/runs/400/jobs')) {
      return response({
        jobs: [
          { name: 'Upload iOS archive to TestFlight', conclusion: 'success', run_attempt: 1 },
          { name: 'Publish iOS to TestFlight', conclusion: 'failure', run_attempt: 1 },
        ],
      });
    }
    return response({ workflow_runs: [] });
  });
  assert.deepEqual(superseding, { ios: null, android: null, iosUpload: 40 });
});

test('fails closed on provider errors', async () => {
  await assert.rejects(
    findSupersedingRelease(input, async () => response({ private: 'body' }, 403)),
    { message: 'Mobile release order check returned HTTP 403.' },
  );
});

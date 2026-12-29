// Real Electron + the packaged setup HTML/JS. All accounts, camera responses,
// and imagery are fixtures; this never starts a camera worker or touches a DB.
const { createRequire } = require('node:module');
const { mkdtempSync, readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const assert = require('node:assert/strict');
const webRequire = createRequire(path.resolve(__dirname, '../../web/package.json'));
const { _electron: electron, expect } = webRequire('@playwright/test');
const authOrigin = 'https://abcdefghijklmnopqrst.supabase.co';
const appOrigin = 'https://desktop-camera.test';
const root = path.resolve(__dirname, '../../..');
const output =
  process.env.PM_SMOKE_OUTPUT || mkdtempSync(path.join(tmpdir(), 'pm-camera-evidence-'));
mkdirSync(output, { recursive: true });
// Screenshots are supplemental evidence. Headless display/capture failures must
// not replace the assertions that determine whether the camera journey works.
async function saveScreenshot(page, name) {
  try {
    await page.screenshot({ path: path.join(output, name) });
  } catch (error) {
    process.stderr.write(`Optional screenshot ${name} unavailable: ${error.message}\n`);
  }
}
let assets;
let previewReady = false;
let connected = false;
let credentialAttempts = 0;
let workspaceHandoffs = 0;
let connectAttempts = 0;
let viewOnly = false;
let viewRequests = 0;
let liveAccess = true;
const liveCameraId = '22222222-2222-4222-8222-222222222222';
let releaseConnect;
const connectGate = new Promise((resolve) => {
  releaseConnect = resolve;
});
let committed;
const requests = [];
async function saveNavigationTrace(application, failed) {
  try {
    const trace = {
      workspaceHandoffs,
      credentialAttempts,
      connectAttempts,
      lateNavigationFailures: await application.evaluate(
        () => global.cameraSmoke.lateNavigationFailures,
      ),
      cancelledNavigationFailures: await application.evaluate(
        () => global.cameraSmoke.cancelledNavigationFailures,
      ),
      viewRequests,
      liveInvalidations: await application.evaluate(() => global.cameraSmoke.liveInvalidations),
      requests,
      navigation: await application.evaluate(() => global.cameraSmoke.navigation),
    };
    const text = JSON.stringify(trace, null, 2) + '\n';
    writeFileSync(path.join(output, 'navigation.json'), text);
    if (failed) process.stderr.write(text);
  } catch (error) {
    process.stderr.write(`Optional navigation trace unavailable: ${error.message}\n`);
  }
}
const camera = { key: 'ip:192.168.1.120', camera_index: 1, camera_total: 1, name: 'Test camera' };
const setup = {
  cameras: [
    { id: 'camera-1', ip_address: '192.168.1.120', status: 'inactive', label: 'Pantry camera' },
  ],
  rooms: [{ id: 'room-1', name: 'Pantry' }],
};
camera.ip = setup.cameras[0].ip_address;
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  requests.push({ at: Date.now(), path: url.pathname, query: [...url.searchParams.keys()] });
  const send = (body, type = 'application/json', status = 200) => {
    response.writeHead(status, { 'Content-Type': type });
    response.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  if (url.pathname === '/setup') return send(assets.html, 'text/html');
  if (url.pathname === '/setup/app.js') return send(assets.js, 'application/javascript');
  if (url.pathname === '/setup/style.css') return send(assets.css, 'text/css');
  if (url.pathname === '/authorize') return send({ session: 'fixture-session' });
  if (url.pathname === '/api/ui/cameras/live-access') {
    assert.equal(url.searchParams.get('agentId'), '11111111-1111-4111-8111-111111111111');
    return send({
      ok: true,
      data: {
        agentId: url.searchParams.get('agentId'),
        cameraIds: liveAccess ? [liveCameraId] : [],
      },
    });
  }
  if (url.pathname === '/login-fixture')
    return send(
      `<a href="${authOrigin}/auth/v1/authorize?provider=google">Sign in</a>`,
      'text/html',
    );
  if (url.pathname === '/login') return send('<h1>Email sign-in</h1>', 'text/html');
  if (url.pathname === '/google-fixture') {
    const oauth = new URL('/auth/v1/authorize', authOrigin);
    oauth.searchParams.set('provider', 'google');
    oauth.searchParams.set('code_challenge', 'x'.repeat(43));
    oauth.searchParams.set('code_challenge_method', 's256');
    oauth.searchParams.set('redirect_to', `${appOrigin}/auth/callback?next=/camera/connect`);
    return send(`<a href="${oauth.href}">Continue with Google</a>`, 'text/html');
  }
  if (url.pathname.startsWith('/setup/assets/')) {
    const name = path.basename(url.pathname);
    if (!['mark.png', 'wordmark.png', 'dm-sans-latin.woff2', 'manrope-latin.woff2'].includes(name))
      return send({}, 'application/json', 404);
    return send(
      readFileSync(path.join(root, 'agent/procuremate_agent/bridge/assets', name)),
      name.endsWith('.png') ? 'image/png' : 'font/woff2',
    );
  }
  if (url.pathname.startsWith('/snapshot/')) {
    return send(
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#edf1ef"/><path d="M20 150H620M20 290H620" stroke="#71817a" stroke-width="14"/><g fill="#5a8d82"><rect x="80" y="45" width="85" height="100"/><rect x="190" y="60" width="80" height="85"/><rect x="340" y="180" width="100" height="100"/></g><text x="20" y="335" font-size="18">Synthetic shelf — UI test only</text></svg>',
      'image/svg+xml',
    );
  }
  if (url.pathname === '/state')
    return send({
      paired: true,
      agent_id: 'agent-1',
      cameras: [
        {
          ...camera,
          preview_ready: previewReady,
          connected,
          monitoring_configured: connected,
          view_only: viewOnly,
          view_authorized: viewOnly,
        },
      ],
    });
  if (url.pathname === '/credentials') {
    credentialAttempts++;
    if (credentialAttempts === 1)
      return send(
        { ok: false, error: 'Check the camera username and password.' },
        'application/json',
        401,
      );
    previewReady = true;
    return send({ ok: true });
  }
  if (url.pathname === '/connect') {
    connectAttempts++;
    let body = '';
    for await (const chunk of request) body += chunk;
    committed = JSON.parse(body);
    await connectGate;
    connected = true;
    return send({ ok: true });
  }
  if (url.pathname === '/view-only') {
    let body = '';
    for await (const chunk of request) body += chunk;
    const view = JSON.parse(body);
    assert.equal(view.key, camera.key);
    assert.equal(view.assertion, 'fixture-view-assertion');
    viewOnly = true;
    connected = false;
    previewReady = false;
    viewRequests++;
    return send({ ok: true });
  }
  if (url.pathname === '/preview/start') {
    previewReady = true;
    return send({ ok: true });
  }
  if (url.pathname === '/camera/connect' && url.searchParams.has('finish')) {
    const finish = JSON.parse(Buffer.from(url.searchParams.get('finish'), 'base64url'));
    assert.equal(finish.room_id, 'room-1');
    assert.equal(Object.hasOwn(finish, 'label'), false, 'Camera names come from the room');
    const complete = Buffer.from(
      JSON.stringify({
        key: finish.key,
        camera_id: finish.camera_id,
        monitoring_box: finish.monitoring_box,
      }),
    ).toString('base64url');
    return send(
      `<script>location.replace(${JSON.stringify(`http://127.0.0.1:${server.address().port}/setup#complete=${complete}`)})</script>`,
      'text/html',
    );
  }
  if (url.pathname === '/preview/stop') {
    previewReady = false;
    return send({ ok: true });
  }
  if (url.pathname === '/camera/connect') {
    workspaceHandoffs++;
    const snapshot = Buffer.from(JSON.stringify(setup)).toString('base64url');
    return send(
      `<script>location.replace(${JSON.stringify(`http://127.0.0.1:${server.address().port}/setup#assertion=fixture-assertion&setup=${snapshot}`)})</script>`,
      'text/html',
    );
  }
  if (url.pathname === '/dashboard') {
    // The native window exists before its product page is ready. Keep this
    // response slower than the default five-second locator assertion so the
    // journey always exercises the explicit startup-readiness boundary.
    await new Promise((resolve) => setTimeout(resolve, 6_000));
  }
  return send(
    '<!doctype html><html><head><title>Desktop test workspace</title></head><body><h1>Test workspace</h1><button onclick="window.electronAPI.openCameraSetup()">Camera setup</button></body></html>',
    'text/html',
  );
});

(async () => {
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = server.address().port;
  const python =
    process.env.PM_TEST_PYTHON ||
    path.join(
      root,
      'agent/.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    );
  const exported = spawnSync(
    python,
    [
      '-c',
      'import json; from procuremate_agent.bridge.server import _setup_page_html, _DESKTOP_SETUP_JS, _SETUP_CSS; print(json.dumps({"html": _setup_page_html({"version":"0.2.0","paired":True,"agent_id":"agent-1"}, desktop_managed=True), "js": _DESKTOP_SETUP_JS.decode(), "css": _SETUP_CSS.decode()}))',
    ],
    {
      cwd: path.join(root, 'agent'),
      encoding: 'utf8',
      env: { ...process.env, PROCUREMATE_CLOUD_URL: appOrigin },
    },
  );
  assert.equal(exported.status, 0, exported.stderr);
  assets = JSON.parse(exported.stdout);
  let application;
  let failed = false;
  try {
    application = await electron.launch({
      args: [path.join(__dirname, 'camera-flow-fixture.cjs')],
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PM_SMOKE_PROFILE: mkdtempSync(path.join(tmpdir(), 'pm-camera-profile-')),
        PROCUREMATE_APP_URL: appOrigin,
        PROCUREMATE_AUTH_ORIGIN: authOrigin,
        PROCUREMATE_BRIDGE_PORT: String(port),
      },
    });
    const main = await application.firstWindow();
    await main.waitForURL(`${appOrigin}/dashboard`, { waitUntil: 'load', timeout: 30_000 });
    await expect(main.getByRole('button', { name: 'Camera setup' })).toBeVisible();
    // The real main/preload path checks cloud metadata before returning a local
    // picture. Session and navigation events invalidate that metadata and the UI.
    const liveAccessRequests = () =>
      requests.filter(({ path }) => path === '/api/ui/cameras/live-access').length;
    assert.equal(
      await main.evaluate(async () => {
        try {
          await window.electronAPI.getCameraLiveFrame('../desktop/state');
          return false;
        } catch {
          return true;
        }
      }),
      true,
    );
    assert.equal(liveAccessRequests(), 0, 'Invalid camera IDs never leave Electron');
    assert.equal(
      (await main.evaluate((id) => window.electronAPI.getCameraLiveFrame(id), liveCameraId)).state,
      'live',
    );
    await main.evaluate(() => {
      window.liveResets = 0;
      window.electronAPI.onCameraLiveReset(() => window.liveResets++);
    });
    await application.evaluate(async ({ session }, url) => {
      await session
        .fromPartition('persist:procuremate')
        .cookies.set({ url, name: 'analytics-fixture', value: '1' });
    }, appOrigin);
    assert.equal(
      (await main.evaluate((id) => window.electronAPI.getCameraLiveFrame(id), liveCameraId)).state,
      'live',
    );
    assert.equal(liveAccessRequests(), 1, 'Unrelated cookies do not repeat authorization');
    assert.equal(await main.evaluate(() => window.liveResets), 0);
    const startsBeforeRefresh = await application.evaluate(
      () => global.cameraSmoke.navigation.filter((entry) => entry.kind === 'start').length,
    );
    // Next.js refresh commits its router state with replaceState even when the
    // URL has not changed. That must not interrupt the existing camera view.
    await main.evaluate(() => history.replaceState({ refreshed: true }, '', location.href));
    await expect
      .poll(() =>
        application.evaluate(
          () => global.cameraSmoke.navigation.filter((entry) => entry.kind === 'start').length,
        ),
      )
      .toBe(startsBeforeRefresh + 1);
    assert.equal(
      await main.evaluate(() => window.liveResets),
      0,
      'Refreshing router state at the same URL must preserve the live view',
    );
    assert.equal(
      (await main.evaluate((id) => window.electronAPI.getCameraLiveFrame(id), liveCameraId)).state,
      'live',
    );
    assert.equal(liveAccessRequests(), 1, 'Unchanged-URL refresh keeps its current authorization');
    liveAccess = false;
    await application.evaluate(async ({ session }, url) => {
      await session
        .fromPartition('persist:procuremate')
        .cookies.set({ url, name: 'sb-fixture-auth-token', value: 'fixture-session' });
    }, appOrigin);
    await expect.poll(() => main.evaluate(() => window.liveResets)).toBe(1);
    assert.equal(
      (await main.evaluate((id) => window.electronAPI.getCameraLiveFrame(id), liveCameraId)).state,
      'unavailable',
    );
    assert.equal(liveAccessRequests(), 2);
    assert.equal(
      await application.evaluate(() => global.cameraSmoke.liveFrameReads),
      3,
      'Revocation prevents a local frame read',
    );
    await main.evaluate(() => history.pushState({}, '', '/camera'));
    await expect.poll(() => main.evaluate(() => window.liveResets)).toBe(2);
    await main.evaluate(() => history.replaceState({}, '', '/camera?scope=fixture'));
    await expect.poll(() => main.evaluate(() => window.liveResets)).toBe(3);
    const invalidationsBeforeReload = await application.evaluate(
      () => global.cameraSmoke.liveInvalidations,
    );
    await main.reload();
    assert.equal(
      await application.evaluate(() => global.cameraSmoke.liveInvalidations),
      invalidationsBeforeReload + 1,
      'A full reload at the same URL must still revoke live access',
    );
    await main.getByRole('button', { name: 'Camera setup' }).click();
    const local = main;
    const errors = [];
    local.on('pageerror', (error) => errors.push(error.message));
    await expect(local.getByRole('heading', { name: 'Connect your cameras' })).toBeVisible();
    await expect
      .poll(() => application.evaluate(() => global.cameraSmoke.cancelledNavigationFailures))
      .toBe(1);
    assert.deepEqual(
      await application.evaluate(() =>
        global.cameraSmoke.navigation.filter(
          (entry) =>
            entry.kind === 'loadURL' &&
            entry.path === '/camera/connect' &&
            entry.query.length === 0,
        ),
      ),
      [],
      'An errno-only canceled setup load must not open cloud recovery',
    );
    assert.equal(workspaceHandoffs, 1);
    assert.equal(application.windows().length, 1);
    assert.deepEqual(
      await local.evaluate(() => ({
        marker: window.procuremateDesktopSetup,
        ipc: typeof window.electronAPI,
        google: typeof window.procuremateDesktopGoogleSignIn,
      })),
      { marker: true, ipc: 'undefined', google: 'undefined' },
    );
    await saveScreenshot(local, '01-camera-login.png');
    await local.getByLabel('Username', { exact: true }).fill('fixture-user');
    await local.getByLabel('Password', { exact: true }).fill('fixture-password');
    await local.getByRole('button', { name: 'See live view' }).click();
    await expect(local.getByRole('alert')).toContainText('Check the camera username');
    await local.getByRole('button', { name: 'See live view' }).click();
    await expect(local.getByRole('heading', { name: 'Choose the shelf to watch' })).toBeVisible();
    await expect(local.locator('[name="label"]')).toHaveCount(0);
    await local.getByRole('button', { name: 'Start watching' }).click();
    await expect(local.getByRole('alert')).toContainText('Choose a room');
    await local.getByRole('combobox', { name: /^Room/ }).selectOption('room-1');
    await local.getByRole('button', { name: 'Start watching' }).click();
    await expect(local.getByRole('alert')).toContainText('Draw a box');
    const areaFrame = local.locator('.area-frame');
    // The preceding validation clicks can scroll the preview offscreen on
    // narrow Windows runners. Raw mouse coordinates do not scroll it back.
    await areaFrame.scrollIntoViewIfNeeded();
    const box = await areaFrame.boundingBox();
    assert.ok(box, 'The live preview must have bounds before drawing its watch area');
    await local.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.15);
    await local.mouse.down();
    await local.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.8, { steps: 8 });
    await local.mouse.up();
    await expect(local.locator('.area-status')).toContainText('Watch area saved');
    await local.getByRole('button', { name: 'Start watching' }).click();
    await expect(local.getByRole('alert')).toContainText('Confirm how camera clips are used');
    await local.getByRole('checkbox').check();
    await expect(local.locator('.camera-card .form-error')).toBeEmpty();
    await saveScreenshot(local, '02-camera-area.png');
    // An operator can spend longer than the workspace refresh interval on
    // room/area setup. Focus returning during the local commit must not start
    // another cloud handoff and replace its completion page.
    await local.evaluate(() => {
      sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now() - 31_000));
    });
    await local.getByRole('button', { name: 'Start watching' }).click();
    await expect.poll(() => connectAttempts, { timeout: 30_000 }).toBe(1);
    await local.evaluate(() => window.dispatchEvent(new Event('focus')));
    releaseConnect();
    await expect(local.getByRole('heading', { name: 'Camera setup saved' })).toBeVisible();
    assert.equal(connectAttempts, 1, 'Focus must not repeat the local commit');
    assert.equal(workspaceHandoffs, 1, 'Focus must not replace the local commit');
    assert.equal(committed.camera_id, 'camera-1');
    assert.ok(committed.monitoring_box.width < 0.95);
    await saveScreenshot(local, '03-camera-saved.png');
    await local.getByRole('link', { name: 'Open Cameras', exact: true }).click();
    await expect(main).toHaveURL(`${appOrigin}/camera`);
    await expect.poll(() => application.windows().length).toBe(1);
    assert.equal(workspaceHandoffs, 1, 'Completion must not restart the setup handoff');
    // Removing a camera after setup must invalidate the cached visible snapshot
    // on the next bare Desktop entry, without a manual refresh or focus event.
    setup.cameras[0].dismissed = true;
    connected = false;
    await main.getByRole('button', { name: 'Camera setup' }).click();
    const setupAgain = main;
    await expect(setupAgain.getByRole('heading', { name: 'No cameras to set up' })).toBeVisible();
    await expect(setupAgain.locator('.camera-card')).toHaveCount(0);
    await expect
      .poll(() => application.evaluate(() => global.cameraSmoke.cancelledNavigationFailures))
      .toBe(2);
    // Inject the old failure only after the new page is visibly usable.
    // Windows may cancel its loadURL promise when setup removes the fragment;
    // readiness must not depend on that promise fulfilling.
    await application.evaluate(() => global.cameraSmoke.failObsoleteSetup());
    await expect
      .poll(() => application.evaluate(() => global.cameraSmoke.lateNavigationFailures))
      .toBe(1);
    assert.equal(
      await application.evaluate(() => global.cameraSmoke.cancelledNavigationFailures),
      2,
      'Both signed setup loads must exercise fragment-cleanup cancellation',
    );
    const obsoleteRecoveryLoads = await application.evaluate(() =>
      global.cameraSmoke.navigation.filter(
        (entry) =>
          entry.kind === 'loadURL' && entry.path === '/camera/connect' && entry.query.length === 0,
      ),
    );
    assert.deepEqual(
      obsoleteRecoveryLoads,
      [],
      'An obsolete setup failure must not reopen cloud recovery',
    );
    assert.equal(workspaceHandoffs, 2);
    // A second computer can view this same camera without another activation,
    // room/area change or local counting commit. Keep the original two-handoff
    // assertion above so this extra journey cannot mask a remove/reopen race.
    setup.cameras = [];
    setup.other_cameras = [
      {
        id: 'camera-1',
        ip_address: camera.ip,
        owner_online: false,
        view_assertion: 'fixture-view-assertion',
      },
    ];
    await setupAgain.goto(`${appOrigin}/camera`);
    await setupAgain.getByRole('button', { name: 'Camera setup' }).click();
    await setupAgain.getByRole('button', { name: 'View camera only' }).click();
    await expect(setupAgain.getByText('View only on this computer', { exact: true })).toBeVisible();
    await setupAgain.getByRole('button', { name: 'Use saved camera login' }).click();
    await expect(setupAgain.locator('[data-preview-key]')).toHaveCount(1);
    await expect(setupAgain.getByRole('button', { name: 'Start watching' })).toHaveCount(0);
    await expect(setupAgain.getByRole('button', { name: 'Edit watched area' })).toHaveCount(0);
    await expect(setupAgain.getByRole('combobox')).toHaveCount(0);
    await setupAgain.getByRole('button', { name: 'Close live view' }).click();
    await expect(setupAgain.locator('[data-preview-key]')).toHaveCount(0);
    assert.equal(viewRequests, 1);
    assert.equal(connectAttempts, 1, 'Viewing must never issue another counting commit');
    assert.equal(credentialAttempts, 2, 'Viewing must reuse the saved local login');
    assert.equal(workspaceHandoffs, 3);
    // A cached Google link must return to email sign-in without a provider window.
    await setupAgain.goto(`http://127.0.0.1:${port}/login-fixture`);
    await setupAgain
      .getByRole('link', { name: 'Sign in', exact: true })
      .click({ noWaitAfter: true });
    await expect(setupAgain.getByRole('heading', { name: 'Email sign-in' })).toBeVisible();
    assert.equal(new URL(setupAgain.url()).searchParams.get('redirect'), '/camera/connect');
    assert.equal(application.windows().length, 1);
    assert.equal(await setupAgain.evaluate(() => typeof window.electronAPI), 'object');
    assert.equal(await setupAgain.evaluate(() => window.procuremateDesktopGoogleSignIn), true);
    await setupAgain.goto(`${appOrigin}/google-fixture`);
    await setupAgain
      .getByRole('link', { name: 'Continue with Google' })
      .click({ noWaitAfter: true });
    await expect.poll(() => application.evaluate(() => global.cameraSmoke.external.length)).toBe(1);
    const openedGoogle = await application.evaluate(() => global.cameraSmoke.external[0]);
    const googleCallback = new URL(new URL(openedGoogle).searchParams.get('redirect_to'));
    const state = googleCallback.searchParams.get('desktop_state');
    await application.evaluate(({ app }, state) => {
      app.emit(
        'open-url',
        { preventDefault() {} },
        `procuremate://auth/callback?state=${state}&code=setup-code`,
      );
    }, state);
    await expect(setupAgain).toHaveURL(/\/auth\/callback\?code=setup-code/);
    assert.equal(new URL(setupAgain.url()).searchParams.get('next'), '/camera/connect');
    assert.equal(application.windows().length, 1);
    assert.equal(await setupAgain.evaluate(() => typeof window.electronAPI), 'object');
    await expect.poll(() => application.windows().length).toBe(1);

    assert.deepEqual(errors, []);
    process.stdout.write(
      `PASS: Electron live-frame authorization and reset, setup, failed-login retry, required room/area/consent, local save, fresh snapshot on reopen after removal, second-computer view-only, Google return to setup, and email sign-in recovery. Screenshots: ${output}\n`,
    );
  } catch (error) {
    failed = true;
    if (application) {
      for (const [index, page] of application.windows().entries()) {
        await page.screenshot({ path: path.join(output, `failure-${index}.png`) }).catch(() => {});
        process.stderr.write(
          `Window ${index}: ${page.url()}\n${(
            await page
              .locator('body')
              .innerText()
              .catch(() => '')
          ).slice(0, 2000)}\n`,
        );
      }
    }
    throw error;
  } finally {
    releaseConnect();
    if (application) {
      await saveNavigationTrace(application, failed);
      await application.close();
    }
    server.close();
  }
})().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  server.close();
  process.exitCode = 1;
});

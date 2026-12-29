// Uses the isolated pytest bridge, never the installed app or a real camera.
const assert = require('node:assert/strict');
const fs = require('node:fs');
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  process.stdout.write('Playwright is not installed\n');
  process.exit(77);
}
if (!fs.existsSync(chromium.executablePath())) {
  process.stdout.write('Playwright Chromium is not installed\n');
  process.exit(77);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const base = process.argv[2];
    const previewMode = process.argv[3];
    let pendingSnapshots = 0;
    let peakSnapshots = 0;
    let abortedSnapshots = 0;
    let snapshotsRequested = 0;
    let recoveries = 0;
    let stopped = 0;
    page.on('requestfailed', (request) => {
      if (new URL(request.url()).pathname.startsWith('/snapshot/')) abortedSnapshots += 1;
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      window.cspViolations = [];
      window.previewLoads = [];
      document.addEventListener(
        'load',
        (event) => {
          if (event.target.matches?.('[data-preview-key]')) window.previewLoads.push(Date.now());
        },
        true,
      );
      document.addEventListener('securitypolicyviolation', (event) => {
        window.cspViolations.push(event.violatedDirective);
      });
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) {
        // Continue is a same-window navigation to the signed-in product origin.
        if (url.pathname === '/camera') return route.fulfill({ body: 'Cameras' });
        if (url.pathname === '/camera/connect' && url.searchParams.has('area')) {
          return route.fulfill({ body: 'Area edit received' });
        }
        if (url.pathname === '/camera/connect' && url.searchParams.has('restore')) {
          return route.fulfill({ body: 'Restore intent received' });
        }
        if (url.pathname === '/camera/connect' && url.searchParams.has('reconnect')) {
          return route.fulfill({ body: 'Reconnect intent received' });
        }
        if (url.pathname === '/camera/connect' && url.searchParams.has('finish')) {
          return route.fulfill({ body: 'Saved setup confirmed' });
        }
        throw new Error('Unexpected external request: ' + url.pathname);
      }
      if (url.pathname === '/setup/app.js') {
        const response = await route.fetch();
        const source = await response.text();
        const hooked = source.replace(
          '  initialize().catch(renderError);',
          `  window.setupTest = { renderState: function(state, setup, session) {
            sessionStorage.setItem('procuremate-camera-setup-session', session);
            sessionStorage.setItem('procuremate-camera-setup-data', JSON.stringify(setup));
            window.fixtureState = state;
            renderState(state, setup, session);
          }, stop: stopOpenPreviews };`,
        );
        assert.notEqual(hooked, source);
        return route.fulfill({ response, body: hooked });
      }
      if (url.pathname.startsWith('/snapshot/')) {
        snapshotsRequested += 1;
        pendingSnapshots += 1;
        peakSnapshots = Math.max(peakSnapshots, pendingSnapshots);
        try {
          if (previewMode === 'unavailable' || previewMode?.startsWith('closing'))
            return await route.fulfill({ status: 409, json: { error: 'no_frame' } });
          if (previewMode === 'hung') {
            // A pending response must not leave the previous image looking live.
            await new Promise((resolve) => setTimeout(resolve, 4200));
            return await route.abort();
          }
          const delay = previewMode === 'scanning' ? 2000 : previewMode === 'slow' ? 1400 : 25;
          if (previewMode) await new Promise((resolve) => setTimeout(resolve, delay));
          return await route.fulfill({
            contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="gray"/></svg>',
          });
        } finally {
          pendingSnapshots -= 1;
        }
      }
      if (url.pathname === '/state') {
        if (previewMode === 'closing-state')
          await new Promise((resolve) => setTimeout(resolve, 500));
        return route.fulfill({
          json: {
            ...(await page.evaluate(() => window.fixtureState)),
            diagnostics: { sample: Date.now() },
          },
        });
      }
      if (url.pathname === '/preview/start') {
        recoveries += 1;
        if (previewMode === 'closing') await new Promise((resolve) => setTimeout(resolve, 500));
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/preview/stop') {
        stopped += 1;
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/reconnect/prepare') {
        assert.equal(route.request().headers()['x-bridge-session'], 'session');
        assert.deepEqual(route.request().postDataJSON(), { key: 'ip:192.168.1.9' });
        return route.fulfill({
          json: {
            ok: true,
            local_connection: {
              identity_key: 'ip:192.168.1.9',
              ip: '192.168.1.9',
              mac: null,
              onvif_epr: null,
              rtsp_port: 554,
              rtsp_scheme: 'rtsp',
              rtsp_path: '/stream1',
            },
          },
        });
      }
      if (url.pathname === '/scan')
        return route.fulfill({
          json: {
            ok: true,
            host: '192.168.1.50',
            status: 'candidate_found',
            camera_key: 'ip:192.168.1.50',
          },
        });
      return route.continue();
    });
    const response = await page.goto(base + '/setup');
    assert.match(response.headers()['content-security-policy'], /style-src 'self';/);
    const renderFixture = () =>
      page.evaluate((scanning) => {
        window.setupTest.renderState(
          {
            agent_id: 'agent',
            scanning,
            cameras: [
              {
                key: 'fixture',
                connected: true,
                monitoring_configured: true,
                preview_ready: true,
              },
            ],
          },
          {
            area_edit_token: '33333333-3333-4333-8333-333333333333',
            rooms: [],
            cameras: [
              {
                id: 'camera',
                status: 'active',
                room_name: 'room1',
                device_info: { agent_identity: 'fixture' },
                monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
              },
            ],
          },
          'fixture-session',
        );
      }, previewMode === 'scanning');
    const recovering = previewMode?.startsWith('closing')
      ? page.waitForRequest(previewMode === 'closing-state' ? '**/state' : '**/preview/start')
      : null;
    await renderFixture();
    if (previewMode) {
      if (previewMode.startsWith('closing')) {
        await recovering;
        const beforeStop = snapshotsRequested;
        await page.evaluate(() => window.setupTest.stop());
        await page.waitForTimeout(1000);
        assert.equal(
          snapshotsRequested,
          beforeStop,
          'a late recovery response must not reopen a closed preview',
        );
        assert.equal(stopped, 1);
        assert.deepEqual(errors, []);
        return;
      }
      if (previewMode === 'unavailable' || previewMode === 'hung') {
        await page.waitForTimeout(previewMode === 'hung' ? 3400 : 2200);
        assert.ok(
          recoveries <= 1,
          `repeated ${recoveries} recoveries while frames were unavailable`,
        );
        assert.equal(
          await page.locator('.preview').isVisible(),
          false,
          'a failed or hung preview must not look live',
        );
        const beforeStop = snapshotsRequested;
        await page.evaluate(() => window.setupTest.stop());
        await page.waitForTimeout(1200);
        assert.equal(snapshotsRequested, beforeStop, 'closing setup must stop snapshot requests');
        assert.equal(stopped, 1, 'closing setup releases its one preview');
        assert.deepEqual(errors, []);
        return;
      }
      await page.waitForTimeout(
        previewMode === 'scanning' ? 4500 : previewMode === 'slow' ? 3800 : 1800,
      );
      const loads = await page.evaluate(() => window.previewLoads.length);
      assert.ok(
        loads >= (previewMode === 'slow' || previewMode === 'scanning' ? 2 : 8),
        `Only ${loads} preview frames displayed (${previewMode})`,
      );
      assert.equal(peakSnapshots, 1, 'a slow frame must finish before another snapshot starts');
      assert.equal(abortedSnapshots, 0, 'refresh must not cancel an unfinished image');
      assert.deepEqual(await page.evaluate(() => window.cspViolations), []);
      assert.deepEqual(errors, []);
      await page.locator('.preview').evaluate((img) => (img.dataset.retained = 'yes'));
      await page.waitForTimeout(200);
      assert.equal(
        await page.locator('.preview').getAttribute('data-retained'),
        'yes',
        'frame refresh preserves the drawing element',
      );
      process.stdout.write(
        JSON.stringify({ previewMode, loads, peakSnapshots, abortedSnapshots }) + '\n',
      );
      if (previewMode === 'fast') {
        await page.evaluate(() => {
          sessionStorage.setItem('procuremate-camera-setup-refreshed-at', String(Date.now()));
          window.setupTest.stop();
        });
        const beforeStop = snapshotsRequested;
        await page.waitForTimeout(200);
        assert.equal(snapshotsRequested, beforeStop);
        const beforeResume = await page.evaluate(() => window.previewLoads.length);
        await page.evaluate(() =>
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
        );
        await page.waitForTimeout(1500);
        assert.ok(
          (await page.evaluate(() => window.previewLoads.length)) > beforeResume,
          'restoring a cached setup page resumes fresh frames',
        );
      }
      return;
    }
    await page.locator('.preview').evaluate((img) => img.decode());
    for (const [width, height] of [
      [1280, 720],
      [800, 600],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.scrollTo(0, 0));
      const frame = await page.locator('.area-frame').boundingBox();
      const box = await page.locator('.area-box').boundingBox();
      assert.ok(Math.abs((box.x - frame.x) / frame.width - 0.2) < 0.002);
      assert.ok(Math.abs((box.y - frame.y) / frame.height - 0.25) < 0.002);
      assert.ok(Math.abs(box.width / frame.width - 0.5) < 0.002);
      assert.ok(Math.abs(box.height / frame.height - 0.4) < 0.002);
      const button = page.getByRole('link', { name: 'Continue to Cameras' });
      for (const bottom of [false, true]) {
        await page.evaluate(
          (bottom) => window.scrollTo(0, bottom ? document.body.scrollHeight : 0),
          bottom,
        );
        const bounds = await button.boundingBox();
        assert.ok(
          bounds.y >= 0 && bounds.y + bounds.height <= height,
          'Continue must remain visible',
        );
      }
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
    }
    await page.getByRole('button', { name: 'Edit watched area' }).click();
    await page.getByRole('button', { name: 'Save watched area' }).waitFor();
    await page.locator('.preview').evaluate((img) => img.decode());
    await page.locator('.area-frame').scrollIntoViewIfNeeded();
    const editFrame = await page.locator('.area-frame').boundingBox();
    await page.mouse.move(
      editFrame.x + editFrame.width * 0.1,
      editFrame.y + editFrame.height * 0.1,
    );
    await page.mouse.down();
    await page.mouse.move(
      editFrame.x + editFrame.width * 0.8,
      editFrame.y + editFrame.height * 0.8,
    );
    await page.mouse.up();
    const drawn = await page.locator('.area-box').boundingBox();
    assert.ok(Math.abs(drawn.width / editFrame.width - 0.7) < 0.01);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('[data-area-readonly]').waitFor();
    const restoredFrame = await page.locator('.area-frame').boundingBox();
    const restored = await page.locator('.area-box').boundingBox();
    assert.ok(Math.abs(restored.width / restoredFrame.width - 0.5) < 0.002);
    assert.ok(Math.abs(restored.height / restoredFrame.height - 0.4) < 0.002);
    assert.deepEqual(await page.evaluate(() => window.cspViolations), []);
    assert.deepEqual(errors, []);
    const button = page.getByRole('link', { name: 'Continue to Cameras' });
    assert.equal(await button.getAttribute('target'), null);
    await button.focus();
    await page.keyboard.press('Enter');
    await page.waitForURL('**/camera');
    await page.goto(base + '/setup');
    await renderFixture();
    await page.getByRole('button', { name: 'Edit watched area' }).click();
    await page.getByRole('button', { name: 'Save watched area' }).waitFor();
    await page.locator('.preview').evaluate((img) => img.decode());
    await page.locator('.area-frame').scrollIntoViewIfNeeded();
    const saveFrame = await page.locator('.area-frame').boundingBox();
    await page.mouse.move(
      saveFrame.x + saveFrame.width * 0.1,
      saveFrame.y + saveFrame.height * 0.1,
    );
    await page.mouse.down();
    await page.mouse.move(
      saveFrame.x + saveFrame.width * 0.8,
      saveFrame.y + saveFrame.height * 0.8,
    );
    await page.mouse.up();
    await page.getByRole('button', { name: 'Save watched area' }).click();
    await page.waitForURL('**/camera/connect?area=*');
    const areaPayload = JSON.parse(
      Buffer.from(new URL(page.url()).searchParams.get('area'), 'base64url').toString(),
    );
    assert.equal(areaPayload.camera_id, 'camera');
    assert.equal(areaPayload.edit_token, '33333333-3333-4333-8333-333333333333');
    assert.ok(Math.abs(areaPayload.monitoring_box.width - 0.7) < 0.01);
    assert.ok(Math.abs(areaPayload.monitoring_box.height - 0.7) < 0.01);
    assert.equal(browser.contexts()[0].pages().length, 1);
    // A verified local connection can be new while its cloud camera already
    // owns a room/area. Recovery must show and submit those exact defaults.
    await page.goto(base + '/setup');
    await page.evaluate(() =>
      window.setupTest.renderState(
        {
          agent_id: 'agent',
          cameras: [{ key: 'recovered-fixture', connected: false, preview_ready: true }],
        },
        {
          rooms: [{ id: 'saved-room', name: 'Saved cabinet' }],
          cameras: [
            {
              id: 'retained-camera',
              status: 'active',
              room_id: 'saved-room',
              device_info: { agent_identity: 'recovered-fixture' },
              monitoring_box: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 },
            },
          ],
        },
        'session',
      ),
    );
    await page.getByRole('heading', { name: 'Check your saved watched area' }).waitFor();
    await page.locator('.preview').evaluate((img) => img.decode());
    assert.equal(await page.locator("select[name='room_id']").inputValue(), 'saved-room');
    const recoveredFrame = await page.locator('.area-frame').boundingBox();
    const recoveredBox = await page.locator('.area-box').boundingBox();
    assert.ok(Math.abs((recoveredBox.x - recoveredFrame.x) / recoveredFrame.width - 0.2) < 0.002);
    assert.ok(Math.abs(recoveredBox.width / recoveredFrame.width - 0.5) < 0.002);
    await page.getByRole('button', { name: 'Start watching', exact: true }).click();
    await page.getByText('Confirm how camera clips are used before starting.').waitFor();
    assert.equal(new URL(page.url()).pathname, '/setup');
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Start watching', exact: true }).click();
    await page.waitForURL('**/camera/connect?finish=*');
    const recovered = JSON.parse(
      Buffer.from(new URL(page.url()).searchParams.get('finish'), 'base64url').toString(),
    );
    assert.equal(recovered.camera_id, 'retained-camera');
    assert.equal(recovered.room_id, 'saved-room');
    assert.deepEqual(recovered.monitoring_box, { x: 0.2, y: 0.25, width: 0.5, height: 0.4 });
    await page.goto(base + '/setup');
    await page.evaluate(() =>
      window.setupTest.renderState(
        {
          agent_id: 'agent',
          cameras: [
            { key: 'ip:192.168.1.50', ip: '192.168.1.50' },
            { key: 'ip:192.168.1.51', ip: '192.168.1.51' },
            { key: 'ip:192.168.1.52', ip: '192.168.1.52' },
          ],
        },
        {
          restore_token: 'restore-intent',
          cameras: [
            {
              id: 'saved-camera',
              ip_address: '192.168.1.50',
              dismissed: true,
            },
            { id: 'other-removed-camera', ip_address: '192.168.1.51', dismissed: true },
            { id: 'visible-camera', ip_address: '192.168.1.52' },
          ],
          rooms: [],
        },
        'session',
      ),
    );
    assert.equal(await page.locator('.camera-card').count(), 1);
    await page.getByText("Can't see another camera?", { exact: true }).click();
    await page.getByLabel('Camera IP address').fill('192.168.1.50');
    await page.getByRole('button', { name: 'Find this camera' }).click();
    await page.getByText('This camera was removed.', { exact: false }).waitFor();
    assert.equal(await page.getByLabel('Camera IP address').inputValue(), '192.168.1.50');
    assert.equal(await page.locator('.camera-card').count(), 1);
    await page.getByRole('button', { name: 'Restore this camera', exact: true }).click();
    await page.waitForURL('**/camera/connect?restore=*');
    const restore = JSON.parse(
      Buffer.from(new URL(page.url()).searchParams.get('restore'), 'base64url').toString(),
    );
    assert.deepEqual(restore, {
      agent_id: 'agent',
      camera_id: 'saved-camera',
      token: 'restore-intent',
    });
    await page.goto(base + '/setup');
    await page.evaluate(() =>
      window.setupTest.renderState(
        {
          agent_id: 'agent',
          cameras: [{ key: 'ip:192.168.1.9', ip: '192.168.1.9', preview_ready: true }],
        },
        {
          rooms: [],
          reconnect_token: 'reconnect-intent',
          cameras: [
            {
              id: 'saved-camera',
              status: 'paused',
              room_name: 'Pantry',
              ip_address: '192.168.1.2',
              reconnect_allowed: true,
              reconnect_snapshot: { ip_address: '192.168.1.2' },
            },
            {
              id: 'new-camera',
              status: 'discovered',
              room_id: null,
              ip_address: '192.168.1.9',
              reconnect_snapshot: { ip_address: '192.168.1.9' },
            },
          ],
        },
        'session',
      ),
    );
    await page.getByText('Is this a saved camera with a new IP?', { exact: true }).click();
    await page.locator("select[name='reconnect_camera_id']").selectOption('saved-camera');
    await page
      .getByRole('button', { name: 'This is the same camera — reconnect', exact: true })
      .click();
    await page.waitForURL('**/camera/connect?reconnect=*');
    const reconnect = JSON.parse(
      Buffer.from(new URL(page.url()).searchParams.get('reconnect'), 'base64url').toString(),
    );
    assert.equal(reconnect.saved_camera_id, 'saved-camera');
    assert.equal(reconnect.candidate_camera_id, 'new-camera');
    assert.equal(reconnect.token, 'reconnect-intent');
    assert.equal(reconnect.local_connection.ip, '192.168.1.9');
    assert.equal(reconnect.expected_saved.ip_address, '192.168.1.2');
    assert.ok(reconnect.request_id);
    assert.deepEqual(await page.evaluate(() => window.cspViolations), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

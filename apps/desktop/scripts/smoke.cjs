const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const webRequire = createRequire(path.resolve(__dirname, '../../web/package.json'));
const { _electron, expect } = webRequire('@playwright/test');

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'procuremate-shell-smoke-'));
  let marketingHomeRequests = 0;
  let signedOut = false;
  let fixtureFrameDelayMs = 0;
  let unavailable = true;
  let unavailableRequests = 0;
  let holdDashboardResponse = false;
  let resumeDashboard = null;
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://fixture').pathname;
    if (pathname === '/') marketingHomeRequests++;
    if (pathname === '/fixture-signout' || pathname === '/fixture-signin') {
      signedOut = pathname === '/fixture-signout';
      response.writeHead(302, { Location: '/' });
      response.end();
      return;
    }
    if (pathname === '/dashboard' && signedOut) {
      response.writeHead(302, { Location: '/login' });
      response.end();
      return;
    }
    if (pathname === '/redirect-home') {
      response.writeHead(302, { Location: '/?from=redirect' });
      response.end();
      return;
    }
    if (pathname === '/unavailable') {
      unavailableRequests++;
      if (unavailable) {
        request.socket.destroy();
        return;
      }
    }
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/frame') {
      const sendFrame = () => response.end('<p>Unprivileged frame</p>');
      if (fixtureFrameDelayMs) setTimeout(sendFrame, fixtureFrameDelayMs);
      else sendFrame();
      return;
    }
    const sendPage = () =>
      response.end(
        `<!doctype html><title>Desktop test</title><h1>ProcureMate test</h1><a target="_blank" href="/inventory">Inventory</a><button onclick="void window.electronAPI.openExternal(location.origin + '/reports')">Reports</button><button onclick="void window.electronAPI.openExternal('https://abcdefghijklmnopqrst.supabase.co/auth/v1/authorize?provider=google')">Cached Google sign-in</button><iframe src="/frame"></iframe>`,
      );
    if (pathname === '/dashboard' && holdDashboardResponse) {
      resumeDashboard = sendPage;
      return;
    }
    sendPage();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let desktop;
  try {
    const env = { ...process.env, PROCUREMATE_SMOKE_ROOT: root, PROCUREMATE_APP_URL: origin };
    delete env.ELECTRON_RUN_AS_NODE;
    desktop = await _electron.launch({
      args: [path.resolve(__dirname, 'smoke-bootstrap.cjs')],
      env,
      timeout: 30_000,
    });
    const page = await desktop.firstWindow();
    assert.equal(await desktop.evaluate(({ app }) => app.getName()), 'ProcureMate');
    await page.waitForURL(`${origin}/dashboard`);
    const icons = await desktop.evaluate(() => global.desktopSmoke.icons);
    assert(icons.length > 0);
    assert(
      icons.every(
        (icon) =>
          !icon.empty &&
          path.basename(icon.path) ===
            (process.platform === 'win32' ? 'procuremate.ico' : 'pm-mark.png'),
      ),
    );
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()),
      'ProcureMate',
    );
    if (process.platform !== 'darwin') {
      assert.equal(
        await desktop.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].isMenuBarVisible(),
        ),
        false,
      );
      await desktop.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Alt' });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Alt' });
      });
      assert.equal(
        await desktop.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].isMenuBarVisible(),
        ),
        false,
      );
    }
    assert.equal(await page.evaluate(() => typeof window.electronAPI.getAppVersion), 'function');
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
    // Background throttling stays off, so the page never reads as hidden: it hears
    // from the window instead when it is minimized, hidden in the tray, or back.
    await page.evaluate(() => {
      window.visibilitySmoke = [];
      window.electronAPI.onWindowVisibility((shown) => window.visibilitySmoke.push(shown));
    });
    const heard = () => page.evaluate(() => window.visibilitySmoke);
    // The dashboard can load before the window first shows (it shows on the first
    // paint), so the page may hear "hidden" first; either way it ends up shown.
    await expect.poll(async () => (await heard()).at(-1)).toBe(true);
    const settled = (await heard()).length;
    for (const [action, expected] of [
      ['minimize', [false]],
      ['restore', [false, true]],
      ['hide', [false, true, false]],
      ['show', [false, true, false, true]],
    ]) {
      await desktop.evaluate(
        ({ BrowserWindow }, name) => BrowserWindow.getAllWindows()[0][name](),
        action,
      );
      await expect
        .poll(async () => (await heard()).slice(settled), { timeout: 10_000 })
        .toEqual(expected);
    }
    await page.getByRole('link', { name: 'Inventory' }).click();
    await page.waitForURL(`${origin}/inventory`);
    assert.equal(desktop.windows().length, 1);
    await page.getByRole('button', { name: 'Reports' }).click();
    await page.waitForURL(`${origin}/reports`);
    if (process.platform !== 'darwin') {
      await desktop.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Left', modifiers: ['alt'] });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Left', modifiers: ['alt'] });
      });
      await page.waitForURL(`${origin}/inventory`);
      await desktop.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Right', modifiers: ['alt'] });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Right', modifiers: ['alt'] });
      });
      await page.waitForURL(`${origin}/reports`);
    }
    await desktop.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()
        .items.find((entry) => entry.label === 'View')
        .submenu.items.find((entry) => entry.label === 'Back')
        .click();
    });
    await page.waitForURL(`${origin}/inventory`);
    await desktop.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()
        .items.find((entry) => entry.label === 'View')
        .submenu.items.find((entry) => entry.label === 'Forward')
        .click();
    });
    await page.waitForURL(`${origin}/reports`);
    await desktop.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()
        .items.find((entry) => entry.label === 'View')
        .submenu.items.find((entry) => entry.label === 'Dashboard')
        .click();
    });
    await page.waitForURL(`${origin}/dashboard`);
    assert.deepEqual(await desktop.evaluate(() => global.desktopSmoke.external), []);
    // Older hosted pages or cached content can still request Google sign-in.
    await page.getByRole('button', { name: 'Cached Google sign-in' }).click();
    await page.waitForURL(/\/login\?/);
    assert.match(new URL(page.url()).searchParams.get('error'), /Could not start social sign-in/);
    assert.equal(desktop.windows().length, 1);
    assert.deepEqual(await desktop.evaluate(() => global.desktopSmoke.external), []);
    await page.goto(`${origin}/dashboard`);
    assert.equal(await page.evaluate(() => window.procuremateDesktopGoogleSignIn), true);
    assert.equal(await page.evaluate(() => window.procuremateDesktopAppleSignIn), true);
    if (process.platform === 'win32') {
      const [details] = await desktop.evaluate(() => global.desktopSmoke.appDetails);
      assert.equal(details.appId, 'com.procuremate.app');
      assert.equal(path.basename(details.appIconPath), 'procuremate.ico');
      assert.equal(details.relaunchDisplayName, 'ProcureMate');
      assert(
        details.relaunchCommand.includes(await desktop.evaluate(({ app }) => app.getAppPath())),
      );
    }
    // The app creates PKCE before this navigation. Simulate the provider's
    // single-use response through Electron's real OS deep-link handler.
    for (const provider of ['google', 'apple']) {
      const oauth = new URL('https://abcdefghijklmnopqrst.supabase.co/auth/v1/authorize');
      oauth.searchParams.set('provider', provider);
      oauth.searchParams.set('code_challenge', 'x'.repeat(43));
      oauth.searchParams.set('code_challenge_method', 's256');
      oauth.searchParams.set('redirect_to', `${origin}/auth/callback?next=/inventory`);
      await page.evaluate((url) => {
        window.location.href = url;
      }, oauth.href);
      await page.waitForFunction(() => document.readyState === 'complete');
      const browserUrl = await desktop.evaluate(() => global.desktopSmoke.external.at(-1));
      const callback = new URL(new URL(browserUrl).searchParams.get('redirect_to'));
      const state = callback.searchParams.get('desktop_state');
      assert.match(state, /^[a-f0-9]{64}$/);
      assert.equal(desktop.windows().length, 1);
      await desktop.evaluate(({ app }, state) => {
        app.emit(
          'open-url',
          { preventDefault() {} },
          `procuremate://auth/callback?state=${state}&code=fixture-code`,
        );
      }, state);
      await page.waitForURL(/\/auth\/callback\?code=fixture-code/);
      assert.equal(new URL(page.url()).searchParams.get('next'), '/inventory');
      assert.equal(
        await page.evaluate(() => typeof window.electronAPI.getCameraStatus),
        'function',
      );
      await page.goto(`${origin}/inventory`);
      await desktop.evaluate(({ app }, state) => {
        app.emit(
          'open-url',
          { preventDefault() {} },
          `procuremate://auth/callback?state=${state}&code=fixture-code`,
        );
      }, state);
      assert.equal(page.url(), `${origin}/inventory`);
    }
    const expectProductEntry = async (pathname = '/dashboard') => {
      // Cancelled external navigation leaves Playwright's pending-load bookkeeping
      // open. Read the actual committed URL and rendered fixture through Electron.
      await expect
        .poll(() =>
          desktop.evaluate(async ({ BrowserWindow }) => {
            const contents = BrowserWindow.getAllWindows()[0].webContents;
            const document = await contents.executeJavaScript(
              '({url: location.href, heading: document.querySelector("h1")?.textContent, readyState: document.readyState})',
            );
            return {
              url: contents.getURL(),
              loading: contents.isLoading(),
              document,
            };
          }),
        )
        .toEqual({
          url: `${origin}${pathname}`,
          loading: false,
          document: {
            url: `${origin}${pathname}`,
            heading: 'ProcureMate test',
            readyState: 'complete',
          },
        });
    };
    // Exercise the actual shell handlers, including full-page sign-out navigation,
    // redirects, popup/IPC links and an App Router-style history transition.
    for (const destination of ['/?from=signout#top', '/redirect-home']) {
      await page.goto(`${origin}/inventory`);
      await page.evaluate((destination) => {
        window.location.href = destination;
      }, destination);
      await expectProductEntry();
    }
    await page.goto(`${origin}/inventory`);
    await page.evaluate(() => {
      window.open('/#home', '_blank');
    });
    await expectProductEntry();
    await page.goto(`${origin}/inventory`);
    await page.evaluate(() => {
      void window.electronAPI.openExternal(location.origin + '/?from=ipc');
    });
    await expectProductEntry();
    await page.goto(`${origin}/inventory`);
    await page.evaluate(() => history.pushState({}, '', '/?from=client'));
    await expectProductEntry();
    const rootCallback = '/?code=fixture-root-code&state=fixture-state&next=%2Finventory';
    await page.evaluate((path) => {
      window.location.href = path;
    }, rootCallback);
    await expect
      .poll(() =>
        desktop.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].webContents.getURL(),
        ),
      )
      .toBe(`${origin}/auth/callback${rootCallback.slice(1)}`);
    await page.goto(`${origin}/dashboard`);
    assert.equal(marketingHomeRequests, 0, 'Desktop requested the public marketing homepage');
    // A committed URL and visible heading can precede the load finishing.
    // Keep a child frame pending to exercise readiness on the history return.
    fixtureFrameDelayMs = 300;
    for (const [path, action] of [
      ['/privacy', 'navigate'],
      ['/pricing', 'popup'],
      ['/security', 'ipc'],
      ['/terms', 'history'],
    ]) {
      const before = await desktop.evaluate(() => global.desktopSmoke.external.length);
      await page.evaluate(
        ({ path, action }) => {
          if (action === 'navigate') window.location.href = path;
          else if (action === 'popup') window.open(path, '_blank');
          else if (action === 'ipc') void window.electronAPI.openExternal(location.origin + path);
          else history.pushState({}, '', path);
        },
        { path, action },
      );
      await expect
        .poll(() => desktop.evaluate(() => global.desktopSmoke.external.length))
        .toBe(before + 1);
      assert.equal(
        await desktop.evaluate(() => global.desktopSmoke.external.at(-1)),
        `${origin}${path}`,
      );
      await expectProductEntry();
      assert.equal(desktop.windows().length, 1);
    }
    // A real operator cannot finish signing in before the login document is
    // ready. Hold its child frame to make an early scripted sign-in observable.
    fixtureFrameDelayMs = 300;
    await page.evaluate(() => {
      window.location.href = '/fixture-signout';
    });
    await expectProductEntry('/login');
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.isLoading(),
      ),
      false,
      'Sign-in must wait for the login document to finish loading',
    );
    await page.evaluate(() => {
      window.location.href = '/fixture-signin';
    });
    await expectProductEntry();
    fixtureFrameDelayMs = 0;
    assert.equal(marketingHomeRequests, 0, 'Signed-out Desktop requested the marketing homepage');
    assert.equal(
      await page.evaluate(async () => {
        try {
          await window.electronAPI.openExternal('file:///unsafe');
          return false;
        } catch {
          return true;
        }
      }),
      true,
    );
    await page.evaluate(() => window.electronAPI.syncNotifications('test:account', []));
    const menu = await desktop.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().items.map((item) => item.label),
    );
    assert(menu.includes('Edit'));
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        return !window.isVisible() || window.isMinimized();
      }),
      true,
    );
    await desktop.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu().items.find((entry) => entry.label === 'Window').submenu
        .items[0];
      item.click();
    });
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      true,
    );
    await page.goto(`${origin}/unavailable`).catch(() => undefined);
    await page.waitForURL(/file:.*offline\.html/);
    await page.getByRole('heading', { name: 'Let’s reconnect.' }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('automatic'), '1');
    // The retry keeps the failed route, and the local page never gets privileged IPC.
    assert.equal(await page.getByRole('link').getAttribute('href'), `${origin}/unavailable`);
    assert.equal(
      await page.evaluate(async () => {
        try {
          await window.electronAPI.getCameraStatus();
          return false;
        } catch {
          return true;
        }
      }),
      true,
    );
    const beforeFailedAutomaticRetry = unavailableRequests;
    const completedOfflineLoads = () =>
      desktop.evaluate(
        () =>
          global.desktopSmoke.navigation.filter(
            (entry) => entry.kind === 'finished' && entry.path.endsWith('/offline.html'),
          ).length,
      );
    const initialOfflineLoads = await completedOfflineLoads();
    await desktop.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const show = window.show;
      const focus = window.focus;
      global.desktopSmoke.retryShows = 0;
      global.desktopSmoke.retryFocuses = 0;
      window.show = (...args) => {
        global.desktopSmoke.retryShows++;
        return show.apply(window, args);
      };
      window.focus = (...args) => {
        global.desktopSmoke.retryFocuses++;
        return focus.apply(window, args);
      };
      global.desktopSmoke.restoreFocusMethods = () => {
        window.show = show;
        window.focus = focus;
      };
    });
    // Keep the outage through one real retry. Its replacement offline document
    // must rearm without requesting native focus. Instrument those calls because
    // Windows can refuse to blur the only fixture window in an automated run.
    await expect
      .poll(completedOfflineLoads, { timeout: 40_000 })
      .toBeGreaterThan(initialOfflineLoads);
    assert(unavailableRequests > beforeFailedAutomaticRetry);
    assert.equal(new URL(page.url()).searchParams.get('automatic'), '1');
    assert.deepEqual(
      await desktop.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        global.desktopSmoke.restoreFocusMethods();
        return {
          visible: window.isVisible(),
          showCalls: global.desktopSmoke.retryShows,
          focusCalls: global.desktopSmoke.retryFocuses,
        };
      }),
      { visible: true, showCalls: 0, focusCalls: 0 },
      'A failed automatic retry changed native visibility or requested focus',
    );
    const beforeAutomaticRecovery = unavailableRequests;
    unavailable = false;
    // Exercise the real renderer timer, without a manual retry or a synthetic
    // online event. Recovery must retain the failed route in the same window.
    await page.waitForURL(`${origin}/unavailable`, { timeout: 40_000 });
    await expectProductEntry('/unavailable');
    assert(unavailableRequests > beforeAutomaticRecovery);
    assert.equal(desktop.windows().length, 1);

    unavailable = true;
    await page.goto(`${origin}/unavailable`).catch(() => undefined);
    await page.waitForURL(/file:.*offline\.html/);
    await page.getByRole('heading', { name: 'Let’s reconnect.' }).waitFor();
    const beforeCompetingNavigation = unavailableRequests;
    holdDashboardResponse = true;
    await page.evaluate(() => {
      window.setTimeout(() => window.dispatchEvent(new Event('online')), 250);
    });
    await desktop.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()
        .items.find((entry) => entry.label === 'View')
        .submenu.items.find((entry) => entry.label === 'Dashboard')
        .click();
    });
    await expect.poll(() => typeof resumeDashboard).toBe('function');
    // Keep the replacement navigation pending beyond the queued online event:
    // a stale recovery must not steal the operator's new destination.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(unavailableRequests, beforeCompetingNavigation);
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.isLoadingMainFrame(),
      ),
      true,
    );
    holdDashboardResponse = false;
    resumeDashboard();
    resumeDashboard = null;
    await expectProductEntry();
    // A start-at-login launch keeps its window hidden; a product URL that fails
    // while the network is still coming up must not force that window open.
    await page.goto(`${origin}/dashboard`);
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      false,
    );
    await page.goto(`${origin}/unavailable`).catch(() => undefined);
    await page.waitForURL(/file:.*offline\.html/);
    await page.getByRole('heading', { name: 'Let\u2019s reconnect.' }).waitFor();
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      false,
    );
    unavailable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForURL(`${origin}/unavailable`);
    await expectProductEntry('/unavailable');
    assert.equal(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      false,
      'Automatic connection recovery revealed a hidden window',
    );
    assert.equal(desktop.windows().length, 1);
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
    const reopened = desktop.waitForEvent('window');
    await desktop.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()
        .items.find((item) => item.label === 'Window')
        .submenu.items[0].click();
    });
    await (await reopened).waitForURL(`${origin}/dashboard`);
    assert.equal(desktop.windows().length, 1);
    // Tray actions and notification clicks must also recreate a destroyed
    // window, keeping their requested destination through the loading screen.
    for (const destination of ['notification', 'camera']) {
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
      const recreated = desktop.waitForEvent('window', { timeout: 5_000 });
      await desktop.evaluate((_electron, target) => {
        if (target === 'notification') {
          global.desktopSmoke.openNotification(process.env.PROCUREMATE_APP_URL + '/inventory');
        } else {
          global.desktopSmoke.openCameraSetup();
        }
      }, destination);
      const target = destination === 'notification' ? '/inventory' : '/camera/connect';
      await recreated;
      // The refused loopback request fails before its cloud fallback loads.
      // Observe the settled destination rather than treating that expected
      // intermediate failure as the outcome of the whole navigation.
      await webRequire('@playwright/test')
        .expect.poll(
          () =>
            desktop.evaluate(({ BrowserWindow }) => {
              const contents = BrowserWindow.getAllWindows()[0].webContents;
              return contents.isLoadingMainFrame() ? null : contents.getURL();
            }),
          { timeout: 5_000 },
        )
        .toBe(`${origin}${target}`);
      assert.equal(desktop.windows().length, 1);
    }
    await desktop.evaluate(
      ({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0].loadURL(url),
      `${origin}/dashboard`,
    );
    // Playwright's Page stays marked crashed. Inspect the replacement renderer
    // through Electron main, including the recovery link's real navigation.
    const recovery = await desktop.evaluate(async ({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          contents.removeListener('did-finish-load', finished);
          reject(new Error('Renderer crash did not open recovery'));
        }, 5_000);
        const finished = () => {
          clearTimeout(timer);
          resolve();
        };
        contents.once('did-finish-load', finished);
        contents.forcefullyCrashRenderer();
      });
      return {
        url: contents.getURL(),
        href: await contents.executeJavaScript("document.querySelector('a').href"),
      };
    });
    assert.match(recovery.url, /file:.*offline\.html/);
    assert.equal(new URL(recovery.url).searchParams.get('automatic'), '0');
    assert.equal(recovery.href, `${origin}/dashboard`);
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        "document.querySelector('a').click()",
      ),
    );
    await webRequire('@playwright/test')
      .expect.poll(
        () =>
          desktop.evaluate(({ BrowserWindow }) => {
            const contents = BrowserWindow.getAllWindows()[0].webContents;
            return contents.isLoadingMainFrame() ? null : contents.getURL();
          }),
        { timeout: 5_000 },
      )
      .toBe(`${origin}/dashboard`);

    unavailable = true;
    await desktop.evaluate(({ BrowserWindow }, url) => {
      void BrowserWindow.getAllWindows()[0]
        .loadURL(url)
        .catch(() => undefined);
    }, `${origin}/unavailable`);
    await expect
      .poll(() =>
        desktop.evaluate(({ BrowserWindow }) => {
          const contents = BrowserWindow.getAllWindows()[0].webContents;
          return contents.isLoadingMainFrame() ? null : contents.getURL();
        }),
      )
      .toMatch(/file:.*offline\.html/);
    const beforeQuitRetry = unavailableRequests;
    await desktop.evaluate(({ app }) => {
      global.desktopSmoke.holdStop = true;
      app.quit();
    });
    await expect
      .poll(() => desktop.evaluate(() => typeof global.desktopSmoke.releaseStop))
      .toBe('function');
    const quitRetry = await desktop.evaluate(async ({ BrowserWindow }, retryUrl) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      const navigation = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          contents.removeListener('will-navigate', attempted);
          reject(new Error('Offline retry did not reach the quit navigation guard'));
        }, 5_000);
        const attempted = (event, url) => {
          if (url !== retryUrl) return;
          clearTimeout(timer);
          contents.removeListener('will-navigate', attempted);
          resolve({ prevented: event.defaultPrevented });
        };
        contents.on('will-navigate', attempted);
      });
      await contents.executeJavaScript("window.dispatchEvent(new Event('online'))");
      return navigation;
    }, `${origin}/unavailable`);
    assert.deepEqual(quitRetry, { prevented: true });
    assert.equal(unavailableRequests, beforeQuitRetry);
    await desktop.evaluate(() => global.desktopSmoke.releaseStop());
    await desktop.close();
    desktop = null;
    process.stdout.write(
      'PASS: real Electron preload, Google and Apple browser return/replay rejection, popup navigation, IPC navigation/security, native menu, branded Windows identity, close/reopen/recreate, renderer crash recovery, automatic offline recovery after repeated failure without focus requests, hidden-window recovery, and navigation/quit retry guards\n',
    );
  } catch (error) {
    if (desktop) {
      const navigation = await desktop
        .evaluate(() => global.desktopSmoke.navigation)
        .catch(() => []);
      process.stderr.write(`Shell navigation (paths only): ${JSON.stringify(navigation)}\n`);
    }
    throw error;
  } finally {
    if (desktop) {
      await desktop.evaluate(() => global.desktopSmoke.releaseStop?.()).catch(() => undefined);
      await desktop.close();
    }
    resumeDashboard?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    // This is the exact temporary directory created above, never a user profile.
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
run().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});

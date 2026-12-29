// Exercise the real quit path with synthetic browser state in an isolated profile.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { _electron, expect } = createRequire(path.resolve(__dirname, '../../web/package.json'))(
  '@playwright/test',
);

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-session-retention-'));
  let releasePage;
  const pageReady = new Promise((resolve) => {
    releasePage = resolve;
  });
  const server = http.createServer(async (_request, response) => {
    await pageReady;
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><title>Session fixture</title><h1>Session fixture</h1>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = {
    ...process.env,
    PROCUREMATE_SMOKE_ROOT: root,
    PROCUREMATE_APP_URL: origin,
    PROCUREMATE_SMOKE_CAPTURE_UPDATE: '1',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const launch = (extraEnv = {}) =>
    _electron.launch({
      args: [path.resolve(__dirname, 'smoke-bootstrap.cjs')],
      env: { ...env, ...extraEnv },
      timeout: 30_000,
    });
  let desktop;
  try {
    desktop = await launch();
    let page = await desktop.firstWindow();
    // firstWindow fires on creation, before Electron's ready-to-show event.
    await expect
      .poll(() =>
        desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      )
      .toBe(true);
    const startup = await desktop.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return { url: window.webContents.getURL(), visible: window.isVisible() };
    });
    assert.match(startup.url, /loading\.html$/);
    assert.equal(startup.visible, true);
    releasePage();
    await page.waitForURL(`${origin}/dashboard`);
    await page.evaluate(() => {
      document.cookie = 'pm-session-test=synthetic-session; Max-Age=3600; Path=/; SameSite=Lax';
      localStorage.setItem('pm-session-test', 'synthetic-storage');
    });
    assert.match(await page.evaluate(() => document.cookie), /pm-session-test=synthetic-session/);
    await desktop.close();
    desktop = await launch();
    page = await desktop.firstWindow();
    await page.waitForURL(`${origin}/dashboard`);
    assert.match(await page.evaluate(() => document.cookie), /pm-session-test=synthetic-session/);
    assert.equal(
      await page.evaluate(() => localStorage.getItem('pm-session-test')),
      'synthetic-storage',
    );

    // Drive main.ts's actual updater hooks while a camera stop is held. The
    // installer is replaced at its boundary; Electron's cookie store is real.
    await expect
      .poll(() => desktop.evaluate(() => typeof global.desktopSmoke.prepareUpdate))
      .toBe('function');
    await desktop.evaluate(({ session }) => {
      const cookies = session.fromPartition('persist:procuremate').cookies;
      const flush = cookies.flushStore.bind(cookies);
      global.desktopSmoke.flushes = 0;
      cookies.flushStore = async () => {
        await flush();
        global.desktopSmoke.flushes++;
      };
      global.desktopSmoke.holdStop = true;
      global.desktopSmoke.prepared = false;
      global.desktopSmoke.preparation = global.desktopSmoke.prepareUpdate().then(() => {
        global.desktopSmoke.prepared = true;
      });
    });
    await expect.poll(() => desktop.evaluate(() => global.desktopSmoke.flushes)).toBe(1);
    assert.equal(await desktop.evaluate(() => global.desktopSmoke.prepared), false);
    await page.evaluate(() => {
      document.cookie = 'pm-session-test=rotated-during-drain; Max-Age=3600; Path=/; SameSite=Lax';
    });
    await desktop.evaluate(() => global.desktopSmoke.releaseStop());
    await expect.poll(() => desktop.evaluate(() => global.desktopSmoke.prepared)).toBe(true);
    assert.equal(await desktop.evaluate(() => global.desktopSmoke.flushes), 2);
    await desktop.evaluate(() => global.desktopSmoke.failUpdate());
    await expect
      .poll(() =>
        desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      )
      .toBe(true);
    assert.equal(
      await desktop.evaluate(() => global.desktopSmoke.starts),
      2,
      'Failed update did not resume monitoring',
    );

    // A failed update must reset preparation: the next quit has to drain the
    // resumed runtime and persist any further refresh, rather than reuse it.
    await desktop.evaluate(({ app }) => {
      global.desktopSmoke.holdStop = true;
      app.quit();
    });
    await expect.poll(() => desktop.evaluate(() => global.desktopSmoke.stops)).toBe(2);
    await desktop.evaluate(() => global.desktopSmoke.releaseStop());
    await desktop.close();
    desktop = await launch();
    page = await desktop.firstWindow();
    await page.waitForURL(`${origin}/dashboard`);
    assert.match(
      await page.evaluate(() => document.cookie),
      /pm-session-test=rotated-during-drain/,
    );
    await desktop.close();
    desktop = await launch({ PROCUREMATE_SMOKE_HOLD_TAKEOVER: '1' });
    page = await desktop.firstWindow();
    await page.waitForURL(`${origin}/dashboard`);
    // Quit during the asynchronous takeover while cookie persistence is still
    // draining. Finishing startup now must not launch an unowned helper.
    const startsDuringQuit = await desktop.evaluate(async ({ app, session }) => {
      const cookies = session.fromPartition('persist:procuremate').cookies;
      const flush = cookies.flushStore.bind(cookies);
      let hold = true;
      cookies.flushStore = () =>
        hold
          ? new Promise((resolve) => {
              global.desktopSmoke.releaseQuit = () => {
                hold = false;
                resolve();
              };
            })
          : flush();
      app.quit();
      global.desktopSmoke.releaseTakeover();
      await new Promise((resolve) => setImmediate(resolve));
      return global.desktopSmoke.starts;
    });
    try {
      assert.equal(startsDuringQuit, 0, 'Startup launched a helper after quit had begun');
    } finally {
      await desktop.evaluate(() => global.desktopSmoke.releaseQuit());
      await desktop.close();
      desktop = null;
    }
    process.stdout.write(
      'PASS: startup and restart retain synthetic session/storage; update preparation saves rotated cookies before and after runtime drain; failed update restores monitoring/window and the next quit drains again; quitting during takeover never starts a helper.\n',
    );
  } finally {
    releasePage();
    if (desktop) await desktop.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

run().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});

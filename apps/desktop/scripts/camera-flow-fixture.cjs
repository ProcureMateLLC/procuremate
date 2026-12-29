// Isolated Electron entry for camera-flow-smoke.cjs. The real main process,
// preloads and navigation policies run; hardware and OS registration are inert.
const { app, BrowserWindow, ipcMain, net, session, shell } = require('electron');
const { EventEmitter } = require('node:events');
app.setPath('appData', process.env.PM_SMOKE_PROFILE);
app.setAsDefaultProtocolClient = () => true;
app.setLoginItemSettings = () => {};
global.cameraSmoke = {
  external: [],
  navigation: [],
  lateNavigationFailures: 0,
  cancelledNavigationFailures: 0,
  liveFrameReads: 0,
  liveInvalidations: 0,
};
// Record boundary order without retaining query/fragment values, request bodies
// or images. The fixture owns every request; no real account is contacted.
const trace = (kind, url, extra = {}) => {
  let target;
  try {
    target = new URL(url);
  } catch {
    return;
  }
  global.cameraSmoke.navigation.push({
    at: Date.now(),
    kind,
    path: target.pathname,
    query: [...target.searchParams.keys()],
    fragment: [...new URLSearchParams(target.hash.slice(1)).keys()],
    ...extra,
  });
};
const originalLoadURL = BrowserWindow.prototype.loadURL;
const originalHandle = ipcMain.handle;
let bareSetupLoads = 0;
let signedSetupLoads = 0;
let rejectObsoleteSetup;
global.cameraSmoke.failObsoleteSetup = () => {
  if (!rejectObsoleteSetup) throw new Error('No obsolete setup navigation is pending');
  const reject = rejectObsoleteSetup;
  rejectObsoleteSetup = null;
  reject();
};
ipcMain.handle = function (channel, listener) {
  return originalHandle.call(this, channel, (event, ...args) => {
    if (channel === 'camera:setup') trace('setup-ipc', event.senderFrame?.url);
    return listener(event, ...args);
  });
};
BrowserWindow.prototype.loadURL = function (url, options) {
  trace('loadURL', url);
  const result = originalLoadURL.call(this, url, options).catch((error) => {
    trace('loadURL-rejected', url, {
      code: typeof error.code === 'string' ? error.code : null,
      errno: typeof error.errno === 'number' ? error.errno : null,
    });
    throw error;
  });
  const target = new URL(url);
  const fragment = new URLSearchParams(target.hash.slice(1));
  const signedSetup =
    target.pathname === '/setup' && fragment.has('assertion') && fragment.has('setup');
  if (signedSetup && ++signedSetupLoads <= 2) {
    // Windows can reject the current signed load after setup removes its
    // fragment, with errno -3 but an empty code. Reproduce that exact shape
    // on both real signed handoffs, even on platforms where they resolve.
    // The completion page's #complete fragment is not a signed handoff.
    const cancel = () => {
      global.cameraSmoke.cancelledNavigationFailures++;
      trace('fixture-cancelled-load', url, { code: '', errno: -3 });
      throw Object.assign(new Error('Synthetic in-page cancellation'), { code: '', errno: -3 });
    };
    return result.then(cancel, (error) => {
      if (error.code === 'ERR_ABORTED' || error.errno === -3) return cancel();
      throw error;
    });
  }
  if (target.pathname === '/setup' && !target.hash && ++bareSetupLoads === 2) {
    // Reproduce a superseded setup promise failing after the signed handoff
    // has loaded. A platform-specific non-ERR_ABORTED rejection must not send
    // the current page back through cloud recovery a third time.
    void result.catch(() => {});
    return new Promise((_resolve, reject) => {
      rejectObsoleteSetup = () => {
        global.cameraSmoke.lateNavigationFailures++;
        trace('fixture-obsolete-load', url);
        reject(Object.assign(new Error('Synthetic late setup rejection'), { code: 'ERR_FAILED' }));
      };
    });
  }
  return result;
};
app.on('web-contents-created', (_event, contents) => {
  contents.on('did-start-navigation', (_navigation, url, inPlace, isMainFrame) => {
    if (isMainFrame) trace('start', url, { inPlace });
  });
  contents.on('did-fail-load', (_failure, code, description, url, isMainFrame) => {
    if (isMainFrame) trace('failed', url, { code, description });
  });
  contents.on('did-navigate', (_navigation, url) => trace('navigated', url));
});
shell.openExternal = async (url) => {
  global.cameraSmoke.external.push(url);
};
// Intercept fixture traffic before the main window loads; account providers
// are never contacted.
app.whenReady().then(() => {
  session.fromPartition('persist:procuremate').protocol.handle('https', (request) => {
    const url = new URL(request.url);
    if (url.origin === process.env.PROCUREMATE_APP_URL) {
      return net.fetch(
        `http://127.0.0.1:${process.env.PROCUREMATE_BRIDGE_PORT}${url.pathname}${url.search}`,
        { redirect: 'manual' },
      );
    }
    return new Response('Unrecognized test origin', { status: 404 });
  });
});
const status = {
  phase: 'running',
  version: '0.2.0',
  paired: true,
  discoveredCameraCount: 1,
  configuredCameraCount: 0,
  monitoringFault: null,
  cloudError: null,
  storageWarning: null,
  authenticationRequired: null,
  relinkReason: null,
  pairingCodeExpired: false,
  droppedResultsTotal: 0,
  droppedResultsSinceReport: 0,
  runtimeWarning: null,
  restartCount: 0,
  updatedAt: new Date().toISOString(),
};
class FixtureSupervisor extends EventEmitter {
  generation = {};
  start() {}
  async stop() {}
  getStatus() {
    return status;
  }
  async restart() {
    return status;
  }
  liveFrameSource() {
    return {
      agentId: '11111111-1111-4111-8111-111111111111',
      generation: this.generation,
      readFrame: async (cameraId) => {
        global.cameraSmoke.liveFrameReads++;
        return {
          cameraId,
          state: 'live',
          dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
          capturedAt: new Date().toISOString(),
        };
      },
    };
  }
}
require('../dist/helper-supervisor').HelperSupervisor = FixtureSupervisor;
const { CameraLiveFrames } = require('../dist/camera-live-frames');
const invalidateLiveFrames = CameraLiveFrames.prototype.invalidate;
CameraLiveFrames.prototype.invalidate = function () {
  global.cameraSmoke.liveInvalidations++;
  return invalidateLiveFrames.call(this);
};
const legacy = require('../dist/legacy-helper');
legacy.prepareLegacyHelperTakeover = async () => ({ processPresenceAfterStop: 'absent' });
legacy.finalizeLegacyHelperTakeover = async () => 'embedded_active';
require('../dist/tray').setupTray = () => () => {};
require('../dist/updater').setupUpdater = () => {};
require('../dist/main');

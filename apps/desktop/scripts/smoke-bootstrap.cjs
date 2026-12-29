// Real Electron shell with only machine-owned IO replaced. Never touches an
// installed Helper, login registration, browser, or the user's app profile.
const { app, shell, nativeImage, BrowserWindow } = require('electron');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');

const root = process.env.PROCUREMATE_SMOKE_ROOT;
if (!root) throw new Error('Missing isolated smoke directory');
fs.mkdirSync(root, { recursive: true });
app.setPath('appData', root);
fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
app.setPath('logs', path.join(root, 'logs'));
app.setAsDefaultProtocolClient = () => true;
global.desktopSmoke = {
  external: [],
  stopped: false,
  starts: 0,
  stops: 0,
  icons: [],
  appDetails: [],
};
global.desktopSmoke.navigation = [];
const traceNavigation = (kind, url, extra = {}) => {
  try {
    global.desktopSmoke.navigation.push({
      at: Date.now(),
      kind,
      path: new URL(url).pathname,
      ...extra,
    });
  } catch {
    global.desktopSmoke.navigation.push({ at: Date.now(), kind, path: 'invalid', ...extra });
  }
};
app.on('web-contents-created', (_event, contents) => {
  contents.on('did-start-navigation', (_navigation, url, inPlace, isMainFrame) => {
    if (isMainFrame) traceNavigation('start', url, { inPlace });
  });
  contents.on('did-navigate', (_event, url) => traceNavigation('navigated', url));
  contents.on('did-finish-load', () => traceNavigation('finished', contents.getURL()));
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame) traceNavigation('failed', url, { code });
  });
});
const setAppDetails = BrowserWindow.prototype.setAppDetails;
if (process.platform === 'win32') {
  BrowserWindow.prototype.setAppDetails = function (details) {
    global.desktopSmoke.appDetails.push(details);
    return setAppDetails.call(this, details);
  };
}
const loadNativeImage = nativeImage.createFromPath.bind(nativeImage);
nativeImage.createFromPath = (iconPath) => {
  const icon = loadNativeImage(iconPath);
  global.desktopSmoke.icons.push({ path: iconPath, empty: icon.isEmpty() });
  return icon;
};
shell.openExternal = async (url) => {
  global.desktopSmoke.external.push(url);
};

const legacy = require('../dist/legacy-helper');
legacy.prepareLegacyHelperTakeover = async () => {
  if (process.env.PROCUREMATE_SMOKE_HOLD_TAKEOVER === '1') {
    await new Promise((resolve) => {
      global.desktopSmoke.releaseTakeover = resolve;
    });
  }
  return { processPresenceAfterStop: 'absent' };
};
legacy.finalizeLegacyHelperTakeover = async () => 'embedded_active';
const supervisor = require('../dist/helper-supervisor');
const tray = require('../dist/tray');
const setupTray = tray.setupTray;
tray.setupTray = (icon, options) => {
  global.desktopSmoke.openCameraSetup = options.openCameraSetup;
  return setupTray(icon, options);
};
const notifications = require('../dist/notifications');
const createDesktopNotifications = notifications.createDesktopNotifications;
notifications.createDesktopNotifications = (origin, focused, open) => {
  global.desktopSmoke.openNotification = open;
  return createDesktopNotifications(origin, focused, open);
};
supervisor.HelperSupervisor = class extends EventEmitter {
  start() {
    global.desktopSmoke.starts++;
  }
  getStatus() {
    return supervisor.summarizeRuntimeState({ paired: false, cameras: [] }, 0);
  }
  async stop() {
    global.desktopSmoke.stops++;
    if (global.desktopSmoke.holdStop) {
      await new Promise((resolve) => {
        global.desktopSmoke.releaseStop = () => {
          global.desktopSmoke.holdStop = false;
          resolve();
        };
      });
    }
    global.desktopSmoke.stopped = true;
  }
};
if (process.env.PROCUREMATE_SMOKE_CAPTURE_UPDATE === '1') {
  const updater = require('../dist/updater');
  updater.setupUpdater = (prepare, options) => {
    global.desktopSmoke.prepareUpdate = prepare;
    global.desktopSmoke.failUpdate = () =>
      options.onInstallFailed(new Error('Synthetic install failure'));
    return 'started';
  };
  // The smoke owns no native installer and must never block on a real dialog.
  require('electron').dialog.showMessageBox = async () => ({ response: 0 });
}
// Keep all test traffic local, including failures and OAuth probes.
app.whenReady().then(() => {
  const { session } = require('electron');
  session.fromPartition('persist:procuremate').webRequest.onBeforeRequest((details, callback) => {
    callback({
      cancel:
        /^https?:/.test(details.url) &&
        !details.url.startsWith(process.env.PROCUREMATE_APP_URL + '/'),
    });
  });
});
require(path.join(__dirname, '../dist/main.js'));

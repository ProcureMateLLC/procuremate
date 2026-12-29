import { contextBridge, ipcRenderer } from 'electron';
import type {
  CameraEvidencePair,
  CameraHelperStatus,
  CameraLiveFrame,
  DesktopApi,
  StartupPreferenceState,
} from './contracts';

const api: DesktopApi = {
  syncNotifications: (scope, items) =>
    ipcRenderer.invoke('notifications:sync', scope, items) as Promise<void>,
  platform: process.platform,
  getAppVersion: () => ipcRenderer.invoke('app:version') as Promise<string>,
  getCameraStatus: () => ipcRenderer.invoke('camera:status') as Promise<CameraHelperStatus>,
  getCameraLiveFrame: (cameraId) =>
    ipcRenderer.invoke('camera:live-frame', cameraId) as Promise<CameraLiveFrame>,
  getCameraEvidence: (agentId, requestId, index) =>
    ipcRenderer.invoke('camera:evidence', agentId, requestId, index) as Promise<CameraEvidencePair>,
  onCameraLiveReset: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('camera:live-reset', listener);
    return () => ipcRenderer.removeListener('camera:live-reset', listener);
  },
  restartCameraHelper: () => ipcRenderer.invoke('camera:restart') as Promise<CameraHelperStatus>,
  switchCameraWorkspace: () =>
    ipcRenderer.invoke('camera:switch-workspace') as Promise<CameraHelperStatus>,
  openCameraSetup: () => ipcRenderer.invoke('camera:setup') as Promise<void>,
  onCameraUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, status: CameraHelperStatus) =>
      callback(status);
    ipcRenderer.on('camera:update', listener);
    return () => ipcRenderer.removeListener('camera:update', listener);
  },
  onWindowVisibility: (callback) => {
    // The current answer arrives once. A change that arrives before it is newer.
    let settled = false;
    let listening = true;
    const listener = (_event: Electron.IpcRendererEvent, shown: unknown) => {
      if (typeof shown !== 'boolean') return;
      settled = true;
      callback(shown);
    };
    const answer = (shown: boolean) => {
      if (settled || !listening) return;
      settled = true;
      callback(shown);
    };
    ipcRenderer.on('window:visibility', listener);
    void (ipcRenderer.invoke('window:visibility') as Promise<unknown>).then(
      (shown) => answer(shown !== false),
      // A window that cannot say is treated as shown, so the page reads as before.
      () => answer(true),
    );
    return () => {
      listening = false;
      ipcRenderer.removeListener('window:visibility', listener);
    };
  },
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url) as Promise<void>,
  getOpenAtLogin: () => ipcRenderer.invoke('app:getOpenAtLogin') as Promise<boolean>,
  setOpenAtLogin: (enabled) =>
    ipcRenderer.invoke('app:setOpenAtLogin', enabled) as Promise<boolean>,
  getStartupPreference: () =>
    ipcRenderer.invoke('app:getStartupPreference') as Promise<StartupPreferenceState>,
  openStartupSettings: () => ipcRenderer.invoke('app:openStartupSettings') as Promise<void>,
};

// Main supplies these public origins through WebPreferences, not page input.
// Recheck on every navigation: the same window now hosts the local camera UI,
// which must never inherit the product's native controls or status subscription.
const productOrigin = process.argv
  .find((argument) => argument.startsWith('--procuremate-app-origin='))
  ?.slice('--procuremate-app-origin='.length);
const bridgeOrigin = process.argv
  .find((argument) => argument.startsWith('--procuremate-bridge-origin='))
  ?.slice('--procuremate-bridge-origin='.length);
const currentOrigin = window.location.origin;

if (process.isMainFrame && currentOrigin === productOrigin) {
  contextBridge.exposeInMainWorld('electronAPI', api);
  contextBridge.exposeInMainWorld('procuremateDesktopGoogleSignIn', true);
  contextBridge.exposeInMainWorld('procuremateDesktopAppleSignIn', true);
}
if (process.isMainFrame && (currentOrigin === productOrigin || currentOrigin === bridgeOrigin)) {
  contextBridge.exposeInMainWorld('procuremateDesktopSetup', true);
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.procuremateDesktop = 'true';
  });
}

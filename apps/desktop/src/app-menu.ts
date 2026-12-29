import type { MenuItemConstructorOptions } from 'electron';

export function buildAppMenu(
  platform: NodeJS.Platform,
  actions: {
    open: () => void;
    back: () => void;
    forward: () => void;
    dashboard: () => void;
    checkUpdates: () => void;
    quit: () => void;
  },
): MenuItemConstructorOptions[] {
  return [
    {
      label: 'ProcureMate',
      submenu: [
        { role: 'about' },
        { label: 'Check for updates…', click: actions.checkUpdates },
        { type: 'separator' },
        ...(platform === 'darwin'
          ? [
              { role: 'services' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
            ]
          : []),
        { label: 'Quit ProcureMate', accelerator: 'CmdOrCtrl+Q', click: actions.quit },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        {
          label: 'Back',
          accelerator: platform === 'darwin' ? 'Cmd+[' : 'Alt+Left',
          click: actions.back,
        },
        {
          label: 'Forward',
          accelerator: platform === 'darwin' ? 'Cmd+]' : 'Alt+Right',
          click: actions.forward,
        },
        { label: 'Dashboard', accelerator: 'Alt+Home', click: actions.dashboard },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { label: 'Open ProcureMate', click: actions.open },
        { role: 'minimize' },
        { role: 'close' },
      ],
    },
  ];
}

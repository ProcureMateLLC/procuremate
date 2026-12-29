const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') {
  process.stdout.write('Taskbar shortcut smoke: Windows only\n');
} else if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require('electron'), [__filename], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  const { app, shell } = require('electron');
  const { repairWindowsTaskbarShortcuts } = require('../dist/taskbar-shortcuts');
  app
    .whenReady()
    .then(() => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-taskbar-shortcuts-'));
      try {
        const executable = process.execPath;
        const appId = 'com.procuremate.app';
        const repair = (adapter = shell) =>
          repairWindowsTaskbarShortcuts(root, executable, appId, adapter);
        assert.deepEqual(repair(), { updated: 0, failed: 0 });
        const directory = path.join(
          root,
          'Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar',
        );
        fs.mkdirSync(directory, { recursive: true });
        const legacy = path.join(directory, 'User renamed pin.lnk');
        const original = {
          target: executable.toUpperCase(),
          appUserModelId: 'electron.app.ProcureMate',
          args: '--background',
          cwd: root,
          description: 'Preserve this description',
          icon: executable,
          iconIndex: 0,
        };
        assert(shell.writeShortcutLink(legacy, 'create', original));
        const before = shell.readShortcutLink(legacy);
        const otherInstall = path.join(directory, 'Other installation.lnk');
        assert(
          shell.writeShortcutLink(otherInstall, 'create', {
            ...original,
            target: path.join(root, 'Other', 'ProcureMate.exe'),
          }),
        );
        const otherIdentity = path.join(directory, 'Other identity.lnk');
        assert(
          shell.writeShortcutLink(otherIdentity, 'create', {
            ...original,
            appUserModelId: 'another.app',
          }),
        );
        const untouched = [otherInstall, otherIdentity].map((file) => fs.readFileSync(file));
        assert.deepEqual(repair({ ...shell, writeShortcutLink: () => false }), {
          updated: 0,
          failed: 1,
        });
        assert.deepEqual(repair(), { updated: 1, failed: 0 });
        assert.deepEqual(shell.readShortcutLink(legacy), {
          ...before,
          appUserModelId: appId,
          icon: executable,
        });
        [otherInstall, otherIdentity].forEach((file, index) =>
          assert.deepEqual(fs.readFileSync(file), untouched[index]),
        );
        assert.deepEqual(repair(), { updated: 0, failed: 0 });
        fs.writeFileSync(path.join(directory, 'Broken.lnk'), 'not a shortcut');
        assert.deepEqual(repair(), { updated: 0, failed: 1 });
        process.stdout.write(
          'Taskbar shortcut smoke passed: native Windows links, preservation, isolation, retry, and failure handling\n',
        );
      } finally {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert(path.basename(root).startsWith('pm-taskbar-shortcuts-'));
        fs.rmSync(root, { recursive: true, force: true });
      }
      app.exit(0);
    })
    .catch((error) => {
      process.stderr.write(`${error.stack}\n`);
      app.exit(1);
    });
}

const { flipFuses, FuseV1Options, FuseVersion } = require('@electron/fuses');
const path = require('node:path');

exports.default = async function harden(context) {
  const isDarwin = context.electronPlatformName === 'darwin';
  const executable = isDarwin
    ? path.join(context.appOutDir, 'ProcureMate.app', 'Contents', 'MacOS', 'ProcureMate')
    : path.join(context.appOutDir, 'ProcureMate.exe');

  await flipFuses(executable, {
    version: FuseVersion.V1,
    // Mutating the Electron binary invalidates Apple Silicon's ad-hoc signature.
    // Resetting it here keeps unsigned validation builds launchable; production
    // builds receive their Developer ID signature after this afterPack hook.
    resetAdHocDarwinSignature: isDarwin,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
};

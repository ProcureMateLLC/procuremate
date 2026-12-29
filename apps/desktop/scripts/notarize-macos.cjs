const { createRequire } = require('node:module');
const path = require('node:path');
const { notarize } = createRequire(require.resolve('app-builder-lib'))('@electron/notarize');
const { runStapler, isTransientTicketFailure } = require('./macos-ticket.cjs');

module.exports = async function notarizeMac(
  context,
  { env = process.env, notarize: submit = notarize, recoverStaple = runStapler } = {},
) {
  if (context.electronPlatformName !== 'darwin' || env.IS_PRODUCTION !== 'true') {
    throw new Error('The notarization hook requires a production macOS build');
  }
  for (const key of ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) {
    if (!env[key]) throw new Error(`Production notarization is missing ${key}`);
  }
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  try {
    await submit({
      appPath,
      appleApiKey: env.APPLE_API_KEY,
      appleApiKeyId: env.APPLE_API_KEY_ID,
      appleApiIssuer: env.APPLE_API_ISSUER,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // The existing client emits this error only after notarization succeeds.
    // Keep that accepted submission and retry just its interrupted ticket lookup.
    const initialFailure = { status: 68, stdout: '', stderr: error.message };
    if (
      !error.message?.startsWith('Failed to staple your application with code: 68\n') ||
      !isTransientTicketFailure(initialFailure)
    )
      throw error;
    const status = await recoverStaple('staple', appPath, { initialFailure });
    if (status !== 0) throw new Error(`Ticket stapling failed (${status})`, { cause: error });
  }
};

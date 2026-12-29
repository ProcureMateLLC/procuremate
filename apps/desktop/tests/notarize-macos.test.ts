import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

interface NotarizeInput {
  appPath: string;
  appleApiKey: string;
  appleApiKeyId: string;
  appleApiIssuer: string;
}
interface BuildContext {
  electronPlatformName: string;
  appOutDir: string;
  packager: { appInfo: { productFilename: string } };
}
const requireScript = createRequire(__filename);
const notarizeMac = requireScript('../scripts/notarize-macos.cjs') as (
  context: BuildContext,
  dependencies: {
    env: Record<string, string>;
    notarize: (input: NotarizeInput) => Promise<void>;
    recoverStaple: (...args: unknown[]) => Promise<number>;
  },
) => Promise<void>;

const context: BuildContext = {
  electronPlatformName: 'darwin',
  appOutDir: '/build/mac arm64',
  packager: { appInfo: { productFilename: 'ProcureMate' } },
};
const appPath = path.join(context.appOutDir, 'ProcureMate.app');
const networkFailure = new Error(
  'Failed to staple your application with code: 68\n\n' +
    'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost." ' +
    'NSErrorFailingURLStringKey=https://api.apple-cloudkit.com/database/1/com.apple.gk.ticket-delivery/production/public/records/lookup',
);

function dependencies() {
  return {
    env: {
      IS_PRODUCTION: 'true',
      APPLE_API_KEY: '/temporary/signing-key.p8',
      APPLE_API_KEY_ID: 'test-key-id',
      APPLE_API_ISSUER: 'test-issuer',
    },
    notarize: vi.fn<(input: NotarizeInput) => Promise<void>>().mockResolvedValue(),
    recoverStaple: vi.fn<(...args: unknown[]) => Promise<number>>().mockResolvedValue(0),
  };
}

describe('macOS production notarization hook', () => {
  it('uses the existing notarization client once with the release credentials and exact signed app', async () => {
    const deps = dependencies();
    await notarizeMac(context, deps);
    expect(deps.notarize.mock.calls).toEqual([
      [
        {
          appPath,
          appleApiKey: '/temporary/signing-key.p8',
          appleApiKeyId: 'test-key-id',
          appleApiIssuer: 'test-issuer',
        },
      ],
    ]);
    expect(deps.recoverStaple).not.toHaveBeenCalled();
  });

  it('retries only stapling after the client has accepted the notarization submission', async () => {
    const deps = dependencies();
    deps.notarize.mockRejectedValue(networkFailure);
    await notarizeMac(context, deps);
    expect(deps.notarize).toHaveBeenCalledTimes(1);
    expect(deps.recoverStaple.mock.calls).toEqual([
      [
        'staple',
        appPath,
        { initialFailure: { status: 68, stdout: '', stderr: networkFailure.message } },
      ],
    ]);
  });

  it.each([
    'Notarization failed: Invalid',
    networkFailure.message.replace(
      'Failed to staple your application with code: 68',
      'Notarization submission failed',
    ),
    networkFailure.message.replace('-1005', '-1200'),
    'Failed to staple your application with code: 65',
    'Failed to staple your application with code: 68\nInvalid ticket',
  ])('never treats a notarization or trust failure as accepted: %s', async (message) => {
    const deps = dependencies();
    const error = new Error(message);
    deps.notarize.mockRejectedValue(error);
    await expect(notarizeMac(context, deps)).rejects.toBe(error);
    expect(deps.recoverStaple).not.toHaveBeenCalled();
  });

  it('fails the build when ticket retries are exhausted', async () => {
    const deps = dependencies();
    deps.notarize.mockRejectedValue(networkFailure);
    deps.recoverStaple.mockResolvedValue(68);
    await expect(notarizeMac(context, deps)).rejects.toThrow('Ticket stapling failed (68)');
  });

  it.each(['IS_PRODUCTION', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'])(
    'refuses production packaging without %s before submitting',
    async (key) => {
      const deps = dependencies();
      Reflect.deleteProperty(deps.env, key);
      await expect(notarizeMac(context, deps)).rejects.toThrow();
      expect(deps.notarize).not.toHaveBeenCalled();
      expect(deps.recoverStaple).not.toHaveBeenCalled();
    },
  );
});

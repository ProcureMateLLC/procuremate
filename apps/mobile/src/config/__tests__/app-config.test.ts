import { getConfig } from '@expo/config';

import config from '../../../app.config';
import packageMetadata from '../../../package.json';

it('uses the supplied native launch mark at a legible size', () => {
  expect(config.expo.plugins).toContainEqual([
    'expo-splash-screen',
    expect.objectContaining({ image: './assets/brand/icon-aqua.png', imageWidth: 200 }),
  ]);
});

it('exports iOS and Android bundles into separate native artifact directories', () => {
  expect(packageMetadata.scripts).toMatchObject({
    build: 'npm run build:ios && npm run build:android',
    'build:android': 'expo export --platform android --output-dir dist/android',
    'build:ios': 'expo export --platform ios --output-dir dist/ios',
  });
});

it('pins Expo Doctor so the workspace diagnostic is reproducible', () => {
  expect(packageMetadata.scripts.doctor).toBe('expo-doctor');
  expect(packageMetadata.devDependencies['expo-doctor']).toBe('1.20.3');
});

it('uses the package version for local builds and automatic store releases', () => {
  expect(config.expo.version).toBe(packageMetadata.version);
});

it('sets the iOS deployment target through expo-build-properties', () => {
  expect(config.expo.plugins).toContainEqual([
    'expo-build-properties',
    { ios: { deploymentTarget: '16.4' } },
  ]);
});

it('includes the native notification plugin used for direct APNs registration', () => {
  expect(config.expo.plugins).toContain('expo-notifications');
});

it('resolves the exact iOS associated domain for universal auth callbacks', () => {
  const { exp } = getConfig('.');

  expect(exp.ios?.associatedDomains).toEqual(['applinks:www.procuremateai.com']);
});

it('resolves exact native schemes and separate Android intents for landed mobile routes', () => {
  const { exp } = getConfig('.');

  expect(exp.scheme).toBe('procuremate');
  expect(exp.android?.intentFilters).toEqual([
    {
      action: 'VIEW',
      category: ['BROWSABLE', 'DEFAULT'],
      data: [{ scheme: 'procuremate' }],
    },
    {
      action: 'VIEW',
      autoVerify: true,
      category: ['BROWSABLE', 'DEFAULT'],
      data: [
        ...['/auth/callback', '/inventory', '/timeline', '/reports'].map((pathPrefix) => ({
          host: 'www.procuremateai.com',
          pathPrefix,
          scheme: 'https',
        })),
        { host: 'www.procuremateai.com', path: '/requests', scheme: 'https' },
        { host: 'www.procuremateai.com', pathPrefix: '/requests/', scheme: 'https' },
        { host: 'www.procuremateai.com', path: '/receiving', scheme: 'https' },
        { host: 'www.procuremateai.com', pathPrefix: '/receiving/', scheme: 'https' },
        { host: 'www.procuremateai.com', path: '/argus', scheme: 'https' },
        { host: 'www.procuremateai.com', path: '/notifications', scheme: 'https' },
        { host: 'www.procuremateai.com', pathPrefix: '/notifications/', scheme: 'https' },
        { host: 'www.procuremateai.com', path: '/profile', scheme: 'https' },
        { host: 'www.procuremateai.com', path: '/settings', scheme: 'https' },
        { host: 'www.procuremateai.com', path: '/invoices', scheme: 'https' },
        { host: 'www.procuremateai.com', pathPrefix: '/invoices/', scheme: 'https' },
      ],
    },
  ]);
  expect(exp.ios?.associatedDomains).toEqual(['applinks:www.procuremateai.com']);
});

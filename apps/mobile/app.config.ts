import packageMetadata from './package.json';

// Store version + build number, injected by mobile-release.yml. `expo
// prebuild` bakes these into the native projects; without them every release
// was 1.0.0 build 1, and both stores reject a second upload that does not
// increase the build number.
const version = process.env.MOBILE_APP_VERSION ?? packageMetadata.version;
const buildNumber = process.env.MOBILE_BUILD_NUMBER ?? '1';

const config = {
  expo: {
    name: 'ProcureMate',
    slug: 'procuremate',
    scheme: 'procuremate',
    version,
    // The committed brand assets — without these keys prebuild generated the
    // stock Expo icon and a white launch screen, which is unshippable branding
    // and an App Review rejection risk.
    icon: './assets/icon.png',
    newArchEnabled: true,
    ios: {
      associatedDomains: ['applinks:www.procuremateai.com'],
      buildNumber,
      bundleIdentifier: 'com.procuremate.app',
      // The app only talks standard HTTPS, which is exempt from export
      // compliance; declaring it stops App Store Connect asking on every build.
      infoPlist: {
        ITSAppUsesNonExemptEncryption: false,
        NSLocalNetworkUsageDescription:
          'Connect securely to your facility computer to set up cameras and see their live picture.',
      },
      supportsTablet: false,
      usesAppleSignIn: true,
    },
    android: {
      adaptiveIcon: {
        backgroundColor: '#00143F',
        foregroundImage: './assets/icon.png',
      },
      blockedPermissions: ['android.permission.RECORD_AUDIO'],
      intentFilters: [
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
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/auth/callback',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/inventory',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/timeline',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/reports',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/requests',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/requests/',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/receiving',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/receiving/',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/argus',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/notifications',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/notifications/',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/profile',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/settings',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              path: '/invoices',
            },
            {
              scheme: 'https',
              host: 'www.procuremateai.com',
              pathPrefix: '/invoices/',
            },
          ],
        },
      ],
      package: 'com.procuremate.app',
      permissions: ['android.permission.CAMERA'],
      versionCode: Number(buildNumber),
    },
    plugins: [
      'expo-router',
      'expo-secure-store',
      'expo-apple-authentication',
      'expo-font',
      'expo-video',
      [
        'expo-splash-screen',
        {
          backgroundColor: '#FFFFFF',
          image: './assets/brand/icon-aqua.png',
          imageWidth: 200,
          resizeMode: 'contain',
          dark: { backgroundColor: '#071A3D', image: './assets/brand/icon-aqua.png' },
        },
      ],
      [
        'expo-camera',
        {
          barcodeScannerEnabled: true,
          cameraPermission: 'Allow ProcureMate to capture inventory and invoice photos for review.',
          microphonePermission: false,
          recordAudioAndroid: false,
        },
      ],
      [
        'expo-image-picker',
        {
          cameraPermission: 'Allow ProcureMate to capture inventory and invoice photos for review.',
          microphonePermission: false,
          photosPermission: 'Allow ProcureMate to choose inventory and invoice photos for review.',
        },
      ],
      'expo-document-picker',
      'expo-notifications',
      '@sentry/react-native',
      ['expo-build-properties', { ios: { deploymentTarget: '16.4' } }],
    ],
    extra: {
      apiBaseUrl: process.env.EXPO_PUBLIC_API_BASE_URL ?? 'https://www.procuremateai.com',
      supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
      supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
      // Optional: a build without a DSN reports nothing rather than failing.
      sentryDsn: process.env.EXPO_PUBLIC_SENTRY_DSN,
    },
  },
};

export default config;

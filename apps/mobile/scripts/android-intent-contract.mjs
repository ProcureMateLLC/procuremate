import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AndroidConfig } = require('expo/config-plugins');
const VIEW_ACTION = 'android.intent.action.VIEW';
const BROWSABLE_CATEGORY = 'android.intent.category.BROWSABLE';
const DEFAULT_CATEGORY = 'android.intent.category.DEFAULT';

function attributeValues(nodes, attribute) {
  return (nodes ?? []).map((node) => node.$?.[attribute]).filter(Boolean);
}

function hasAttributeValue(nodes, attribute, value) {
  return attributeValues(nodes, attribute).includes(value);
}

function dataAttributes(intentFilter) {
  return (intentFilter.data ?? []).map((datum) => datum.$ ?? {});
}

function expectPureDataAttributes(actual, expected, message) {
  assert.equal(actual.length, 1, `${message} must declare exactly one <data> element`);
  assert.deepEqual(actual[0], expected, message);
}

function expectExactHttpsData(actual) {
  const prefix = (pathPrefix) => ({
    'android:host': 'www.procuremateai.com',
    'android:pathPrefix': pathPrefix,
    'android:scheme': 'https',
  });
  const expected = [
    prefix('/auth/callback'),
    prefix('/inventory'),
    prefix('/timeline'),
    prefix('/reports'),
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/requests',
      'android:scheme': 'https',
    },
    prefix('/requests/'),
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/receiving',
      'android:scheme': 'https',
    },
    prefix('/receiving/'),
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/argus',
      'android:scheme': 'https',
    },
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/notifications',
      'android:scheme': 'https',
    },
    prefix('/notifications/'),
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/profile',
      'android:scheme': 'https',
    },
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/settings',
      'android:scheme': 'https',
    },
    {
      'android:host': 'www.procuremateai.com',
      'android:path': '/invoices',
      'android:scheme': 'https',
    },
    prefix('/invoices/'),
  ];
  const byPath = (left, right) =>
    String(left['android:pathPrefix'] ?? left['android:path']).localeCompare(
      String(right['android:pathPrefix'] ?? right['android:path']),
    );
  assert.deepEqual(
    [...actual].sort(byPath),
    [...expected].sort(byPath),
    'HTTPS intent must target exactly the approved landed route set',
  );
}

function assertAndroidIntentContract(androidManifest) {
  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  const viewBrowsableIntentFilters = (mainActivity['intent-filter'] ?? []).filter(
    (intentFilter) =>
      hasAttributeValue(intentFilter.action, 'android:name', VIEW_ACTION) &&
      hasAttributeValue(intentFilter.category, 'android:name', BROWSABLE_CATEGORY),
  );
  const nativeIntentFilters = viewBrowsableIntentFilters.filter((intentFilter) => {
    const schemes = attributeValues(intentFilter.data, 'android:scheme');
    return schemes.includes('procuremate') || schemes.includes('https');
  });

  assert.ok(
    nativeIntentFilters.length > 0,
    'Android manifest must contain VIEW/BROWSABLE native intent filters',
  );

  for (const intentFilter of nativeIntentFilters) {
    const schemes = attributeValues(intentFilter.data, 'android:scheme');
    assert.ok(
      !(schemes.includes('procuremate') && schemes.includes('https')),
      'Android native intent filters must not mix procuremate and HTTPS schemes',
    );
    assert.deepEqual(
      [...attributeValues(intentFilter.action, 'android:name')].sort(),
      [VIEW_ACTION],
      'native intent filters must declare only the VIEW action',
    );
    assert.deepEqual(
      [...attributeValues(intentFilter.category, 'android:name')].sort(),
      [BROWSABLE_CATEGORY, DEFAULT_CATEGORY].sort(),
      'native intent filters must declare exactly BROWSABLE and DEFAULT categories',
    );
  }

  const customIntentFilters = nativeIntentFilters.filter((intentFilter) =>
    dataAttributes(intentFilter).some((data) => data['android:scheme'] === 'procuremate'),
  );
  assert.ok(
    customIntentFilters.length >= 1,
    'Android manifest must contain at least one pure procuremate custom-scheme intent',
  );

  for (const customIntentFilter of customIntentFilters) {
    assert.equal(
      customIntentFilter.$?.['android:autoVerify'],
      undefined,
      'custom-scheme intent must not enable Android App Links verification',
    );
    expectPureDataAttributes(
      dataAttributes(customIntentFilter),
      { 'android:scheme': 'procuremate' },
      'custom-scheme intent must contain only the procuremate scheme without host or path',
    );
  }

  const httpsIntentFilters = nativeIntentFilters.filter((intentFilter) =>
    dataAttributes(intentFilter).some((data) => data['android:scheme'] === 'https'),
  );
  assert.equal(
    httpsIntentFilters.length,
    1,
    'Android manifest must contain exactly one HTTPS landed-route intent',
  );

  const httpsIntentFilter = httpsIntentFilters[0];
  assert.equal(
    httpsIntentFilter?.$?.['android:autoVerify'],
    'true',
    'HTTPS landed-route intent must enable Android App Links verification',
  );
  expectExactHttpsData(dataAttributes(httpsIntentFilter));
}

export async function assertAndroidIntentContractFromFile(manifestPath) {
  const androidManifest = await AndroidConfig.Manifest.readAndroidManifestAsync(manifestPath);
  assertAndroidIntentContract(androidManifest);
}

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertAndroidIntentContractFromFile } from '../android-intent-contract.mjs';

const customFilter = `
      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.BROWSABLE" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:scheme="procuremate" />
      </intent-filter>`;

const httpsFilter = `
      <intent-filter android:autoVerify="true">
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.BROWSABLE" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/auth/callback" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/inventory" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/timeline" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/reports" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/requests" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/requests/" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/receiving" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/receiving/" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/argus" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/notifications" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/notifications/" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/profile" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/settings" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:path="/invoices" />
        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/invoices/" />
      </intent-filter>`;

function manifestWith(filters) {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
    <activity android:name=".MainActivity" android:launchMode="singleTask">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
${filters}
    </activity>
  </application>
</manifest>`;
}

async function withManifest(xml, assertion) {
  const directory = await mkdtemp(path.join(tmpdir(), 'procuremate-manifest-contract-'));
  const manifestPath = path.join(directory, 'AndroidManifest.xml');

  try {
    await writeFile(manifestPath, xml, 'utf8');
    await assertion(manifestPath);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

test('accepts exactly one pure custom-scheme filter and one exact HTTPS landed-route filter', async () => {
  await withManifest(manifestWith(`${customFilter}${httpsFilter}`), async (manifestPath) => {
    await assert.doesNotReject(assertAndroidIntentContractFromFile(manifestPath));
  });
});

test("accepts Expo's duplicate pure custom-scheme filters as a generated detail", async () => {
  await withManifest(
    manifestWith(`${customFilter}${customFilter}${httpsFilter}`),
    async (manifestPath) => {
      await assert.doesNotReject(assertAndroidIntentContractFromFile(manifestPath));
    },
  );
});

test('rejects a generated filter that mixes custom and HTTPS schemes', async () => {
  const mixedFilter = httpsFilter.replace(
    '</intent-filter>',
    '        <data android:scheme="procuremate" />\n      </intent-filter>',
  );

  await withManifest(manifestWith(mixedFilter), async (manifestPath) => {
    await assert.rejects(
      assertAndroidIntentContractFromFile(manifestPath),
      /must not mix procuremate and HTTPS schemes/,
    );
  });
});

test('rejects custom-scheme filters with verification or URL constraints', async () => {
  const constrainedCustomFilter = customFilter
    .replace('<intent-filter>', '<intent-filter android:autoVerify="true">')
    .replace(
      'android:scheme="procuremate"',
      'android:scheme="procuremate" android:host="auth" android:pathPrefix="/callback"',
    );

  await withManifest(
    manifestWith(`${constrainedCustomFilter}${httpsFilter}`),
    async (manifestPath) => {
      await assert.rejects(
        assertAndroidIntentContractFromFile(manifestPath),
        /custom-scheme intent must not enable Android App Links verification/,
      );
    },
  );
});

test('rejects an HTTPS filter with the wrong host', async () => {
  const broadHttpsFilter = httpsFilter.replaceAll('www.procuremateai.com', 'procuremateai.com');

  await withManifest(manifestWith(`${customFilter}${broadHttpsFilter}`), async (manifestPath) => {
    await assert.rejects(
      assertAndroidIntentContractFromFile(manifestPath),
      /HTTPS intent must target exactly the approved landed route set/,
    );
  });
});

test('rejects an HTTPS filter missing one approved prefix', async () => {
  const missingPrefixFilter = httpsFilter.replace(
    /\s*<data android:scheme="https" android:host="www\.procuremateai\.com" android:pathPrefix="\/reports" \/>/,
    '',
  );

  await withManifest(
    manifestWith(`${customFilter}${missingPrefixFilter}`),
    async (manifestPath) => {
      await assert.rejects(
        assertAndroidIntentContractFromFile(manifestPath),
        /HTTPS intent must target exactly the approved landed route set/,
      );
    },
  );
});

test('rejects a broad HTTPS filter that omits path prefixes', async () => {
  const broadHttpsFilter = httpsFilter.replace(
    /\s*<data android:scheme="https"[^>]+\/>/g,
    '\n        <data android:scheme="https" android:host="www.procuremateai.com" />',
  );

  await withManifest(manifestWith(`${customFilter}${broadHttpsFilter}`), async (manifestPath) => {
    await assert.rejects(
      assertAndroidIntentContractFromFile(manifestPath),
      /HTTPS intent must target exactly the approved landed route set/,
    );
  });
});

test('rejects an extra HTTPS prefix outside the landed route set', async () => {
  const futureHttpsFilter = httpsFilter.replace(
    '</intent-filter>',
    '        <data android:scheme="https" android:host="www.procuremateai.com" android:pathPrefix="/buy" />\n      </intent-filter>',
  );

  await withManifest(manifestWith(`${customFilter}${futureHttpsFilter}`), async (manifestPath) => {
    await assert.rejects(
      assertAndroidIntentContractFromFile(manifestPath),
      /HTTPS intent must target exactly the approved landed route set/,
    );
  });
});

test('rejects broad Profile or Settings prefixes in place of exact paths', async () => {
  for (const route of ['profile', 'settings']) {
    const broadFilter = httpsFilter.replace(
      `android:path="/${route}"`,
      `android:pathPrefix="/${route}"`,
    );
    await withManifest(manifestWith(`${customFilter}${broadFilter}`), async (manifestPath) => {
      await assert.rejects(
        assertAndroidIntentContractFromFile(manifestPath),
        /HTTPS intent must target exactly the approved landed route set/,
      );
    });
  }
});

test('rejects a broad Receiving prefix that would capture sibling web paths', async () => {
  const broadReceivingFilter = httpsFilter
    .replace(
      /\s*<data android:scheme="https" android:host="www\.procuremateai\.com" android:path="\/receiving" \/>/,
      '',
    )
    .replace('android:pathPrefix="/receiving/"', 'android:pathPrefix="/receiving"');

  await withManifest(
    manifestWith(`${customFilter}${broadReceivingFilter}`),
    async (manifestPath) => {
      await assert.rejects(
        assertAndroidIntentContractFromFile(manifestPath),
        /HTTPS intent must target exactly the approved landed route set/,
      );
    },
  );
});

test('rejects a broad Invoices prefix that would capture sibling web paths', async () => {
  const broadInvoicesFilter = httpsFilter
    .replace(
      /\s*<data android:scheme="https" android:host="www\.procuremateai\.com" android:path="\/invoices" \/>/,
      '',
    )
    .replace('android:pathPrefix="/invoices/"', 'android:pathPrefix="/invoices"');

  await withManifest(
    manifestWith(`${customFilter}${broadInvoicesFilter}`),
    async (manifestPath) => {
      await assert.rejects(
        assertAndroidIntentContractFromFile(manifestPath),
        /HTTPS intent must target exactly the approved landed route set/,
      );
    },
  );
});

test('rejects a broad Argus prefix that would capture unlanded conversation paths', async () => {
  const broadArgusFilter = httpsFilter.replace(
    'android:path="/argus"',
    'android:pathPrefix="/argus"',
  );

  await withManifest(manifestWith(`${customFilter}${broadArgusFilter}`), async (manifestPath) => {
    await assert.rejects(
      assertAndroidIntentContractFromFile(manifestPath),
      /HTTPS intent must target exactly the approved landed route set/,
    );
  });
});

test('rejects a broad Notifications prefix that would capture sibling web paths', async () => {
  const broadNotificationsFilter = httpsFilter
    .replace(
      /\s*<data android:scheme="https" android:host="www\.procuremateai\.com" android:path="\/notifications" \/>/,
      '',
    )
    .replace('android:pathPrefix="/notifications/"', 'android:pathPrefix="/notifications"');

  await withManifest(
    manifestWith(`${customFilter}${broadNotificationsFilter}`),
    async (manifestPath) => {
      await assert.rejects(
        assertAndroidIntentContractFromFile(manifestPath),
        /HTTPS intent must target exactly the approved landed route set/,
      );
    },
  );
});

test('rejects an impure HTTPS data element with extra Android constraints', async () => {
  const impureHttpsFilter = httpsFilter.replace(
    'android:pathPrefix="/reports"',
    'android:pathPrefix="/reports" android:mimeType="text/plain"',
  );

  await withManifest(manifestWith(`${customFilter}${impureHttpsFilter}`), async (manifestPath) => {
    await assert.rejects(
      assertAndroidIntentContractFromFile(manifestPath),
      /HTTPS intent must target exactly the approved landed route set/,
    );
  });
});

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertAndroidIntentContractFromFile } from './android-intent-contract.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultManifestPath = path.resolve(
  scriptDirectory,
  '../android/app/src/main/AndroidManifest.xml',
);
const manifestPath = process.argv[2]
  ? path.resolve(process.cwd(), process.argv[2])
  : defaultManifestPath;

await assertAndroidIntentContractFromFile(manifestPath);
process.stdout.write(`Android intent contract verified: ${manifestPath}\n`);

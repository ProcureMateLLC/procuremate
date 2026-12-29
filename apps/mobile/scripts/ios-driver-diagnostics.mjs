import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const failurePatterns = {
  driverTimeout: /iOS driver not ready in time/i,
  ipv4ConnectionFailure: /Failed to connect to \/?127\.0\.0\.1/i,
  ipv6ConnectionFailure: /Failed to connect to .*\[?(?:::1|0:0:0:0:0:0:0:1)/i,
  runnerCommunicationFailure: /Failed to establish communication with the test runner/i,
  runnerNeverStarted: /test runner never began executing tests/i,
  bundleLoadFailure: /Failed to load the test bundle/i,
  missingLibrary: /Library not loaded:/i,
  codeSigningFailure: /Code Signature Invalid|code signature.*(?:invalid|not valid)/i,
  testExecutionFailed: /TEST EXECUTE FAILED|TEST FAILED/,
  javascriptFailure:
    /Unhandled JS Exception|RCTFatal|JavascriptException|ReactNativeJS.*(?:Error|Exception)/i,
  missingJavaScript: /No script URL provided|Unable to load script|Could not find.*main\.jsbundle/i,
  nativeModuleFailure: /TurboModuleRegistry\.getEnforcing|Cannot find native module/i,
  fontLoadFailure: /Failed to load font|ERR_FONT_/i,
  appLaunchFailure: /FBSOpenApplicationServiceErrorDomain|Failed to launch.*com\.procuremate\.app/i,
  watchdogTermination: /watchdog termination|0x8badf00d/i,
  runtimeLogCaptureFailure: /PROCUREMATE_RUNTIME_LOG_CAPTURE_FAILED/,
};

// Driver and app logs can contain paths and application output. Publish only these
// fixed flags, never matching lines, filenames, command JSON or screenshots.
export async function collectIosDriverDiagnostics(roots) {
  const result = {
    logsInspected: 0,
    unreadableLogs: 0,
    ...Object.fromEntries(Object.keys(failurePatterns).map((key) => [key, false])),
  };
  const seen = new Set();
  async function visit(directory) {
    const absolute = path.resolve(directory);
    if (seen.has(absolute)) return;
    seen.add(absolute);
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const filename = path.join(absolute, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (
        entry.isFile() &&
        (['maestro.log', 'procuremate-runtime.log', 'procuremate-launch.log'].includes(
          entry.name,
        ) ||
          /^xctest_runner_[\d_-]+\.log$/.test(entry.name))
      ) {
        try {
          const log = await readFile(filename, 'utf8');
          result.logsInspected += 1;
          for (const [key, pattern] of Object.entries(failurePatterns)) {
            result[key] ||= pattern.test(log);
          }
        } catch {
          result.unreadableLogs += 1;
        }
      }
    }
  }
  for (const root of roots) await visit(root);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await collectIosDriverDiagnostics(process.argv.slice(2));
  process.stdout.write(`iOS driver diagnostics: ${JSON.stringify(result)}\n`);
}

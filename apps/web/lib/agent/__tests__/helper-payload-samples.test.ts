import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { agentResultIngestSchema, heartbeatSchema } from '@/lib/agent/schemas';

// This is the documented CAMERA_AGENT_MIN_VERSION target; raise both together.
const SUPPORTED_HELPER_FLOOR = '0.3.0';
const samplesRoot = path.resolve(process.cwd(), '../../fixtures/contracts/helper-payloads');
const sampleSchema = z
  .object({
    helper_version: z.string(),
    heartbeats: z.array(z.unknown()).min(1),
    results: z.array(z.unknown()).min(2),
  })
  .strict();

function supported(version: string): boolean {
  const floor = SUPPORTED_HELPER_FLOOR.split('.').map(Number);
  const parts = version.split('.').map(Number);
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== floor[index]) return (parts[index] ?? 0) > (floor[index] ?? 0);
  }
  return true;
}

describe('published Helper payload compatibility', () => {
  const files = readdirSync(samplesRoot).filter(
    (file) => /^\d+\.\d+\.\d+\.json$/.test(file) && supported(file.slice(0, -5)),
  );

  it('keeps at least one supported Helper sample', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`accepts every heartbeat and result from Helper ${file.slice(0, -5)}`, () => {
      const sample = sampleSchema.parse(
        JSON.parse(readFileSync(path.join(samplesRoot, file), 'utf8')),
      );
      expect(sample.helper_version).toBe(file.slice(0, -5));
      for (const heartbeat of sample.heartbeats)
        expect(heartbeatSchema.safeParse(heartbeat).success).toBe(true);
      for (const result of sample.results)
        expect(agentResultIngestSchema.safeParse(result).success).toBe(true);
    });
  }
});

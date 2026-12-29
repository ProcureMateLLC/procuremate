import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ALL_VERTICALS, getVerticalConfig } from '@procuremate/shared-types';
import { MONITORING_NOTICE_VERSION } from '../notice';

describe('MONITORING_NOTICE_VERSION (PM-641)', () => {
  it('names the notice every vertical prints: a template change needs a new version', () => {
    // Workspaces that acknowledged another version are asked to post the new
    // notice. If this fails because a signageTemplate changed, bump
    // MONITORING_NOTICE_VERSION when the change alters what the notice says,
    // then pin the new digest here.
    const templates = [...ALL_VERTICALS]
      .sort()
      .map((vertical) => [vertical, getVerticalConfig(vertical).signageTemplate]);
    const sha256 = createHash('sha256').update(JSON.stringify(templates)).digest('hex');
    expect({ version: MONITORING_NOTICE_VERSION, sha256 }).toEqual({
      version: '2026-10-23',
      sha256: '0928875b092a7217f2672f22ae1ceb3ed58c884ebf958f641a6ce131a56abad2',
    });
  });
});

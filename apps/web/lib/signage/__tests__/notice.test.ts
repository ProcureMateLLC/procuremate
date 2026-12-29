import { describe, expect, it } from 'vitest';
import {
  ALL_VERTICALS,
  CAMERA_CLIP_NOTICE_SENTENCE,
  getVerticalConfig,
} from '@procuremate/shared-types';
import { buildMonitoringNotice, NOTICE_FILENAME } from '../notice';

describe('buildMonitoringNotice', () => {
  it('uses the vertical signage template as the statement', () => {
    const notice = buildMonitoringNotice({ vertical: 'pharmacy' });
    expect(notice.statement).toBe(getVerticalConfig('pharmacy').signageTemplate);
    expect(notice.statement).toContain('Inventory tracking system in operation.');
  });

  it('renders a facility line when a name is given, trimmed', () => {
    const notice = buildMonitoringNotice({
      vertical: 'homeless_shelter',
      facilityName: '  Harbor House  ',
    });
    expect(notice.facilityLine).toBe('Harbor House');
  });

  it('omits the facility line when the name is blank or missing', () => {
    expect(buildMonitoringNotice({ vertical: 'homeless_shelter' }).facilityLine).toBeNull();
    expect(
      buildMonitoringNotice({ vertical: 'homeless_shelter', facilityName: '   ' }).facilityLine,
    ).toBeNull();
  });

  it('includes an effective-date footer only when a date is supplied (stays pure/deterministic)', () => {
    expect(buildMonitoringNotice({ vertical: 'grocery_store' }).footer).toBeNull();
    expect(buildMonitoringNotice({ vertical: 'grocery_store', date: 'June 29, 2026' }).footer).toBe(
      'Effective June 29, 2026',
    );
  });

  it.each(ALL_VERTICALS)('discloses clips and people on the %s notice', (vertical) => {
    const notice = buildMonitoringNotice({ vertical });
    expect(notice.statement).toContain(CAMERA_CLIP_NOTICE_SENTENCE);
    expect(notice.statement).not.toMatch(
      /No video is recorded or stored|No PHI is captured|No patient information is captured|No resident information is captured|no personnel surveillance/i,
    );
  });

  it('produces a non-empty heading and statement for every vertical', () => {
    for (const vertical of ALL_VERTICALS) {
      const notice = buildMonitoringNotice({ vertical });
      expect(notice.heading.length).toBeGreaterThan(0);
      expect(notice.statement.length).toBeGreaterThan(0);
    }
  });

  it('exposes a stable download filename', () => {
    expect(NOTICE_FILENAME).toBe('monitoring-notice.pdf');
  });
});

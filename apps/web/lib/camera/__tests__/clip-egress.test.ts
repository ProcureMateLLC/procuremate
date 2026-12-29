import { describe, expect, it } from 'vitest';
import { isClipEgressAuthorized } from '../clip-egress';

const org = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('facility authorization for camera clips', () => {
  it('permits only an explicitly listed organization', () => {
    expect(isClipEgressAuthorized(org, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: org })).toBe(true);
    expect(isClipEgressAuthorized(other, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: org })).toBe(false);
  });
  it('matches whole identifiers, ignoring case and surrounding whitespace', () => {
    expect(
      isClipEgressAuthorized('  ' + org.toUpperCase() + ' ', {
        CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: ' ' + other + ', ' + org + ' ',
      }),
    ).toBe(true);
    expect(
      isClipEgressAuthorized(org, {
        CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: other + org,
      }),
    ).toBe(false);
  });
  it.each([undefined, '', '  ,  ', '*'])('fails closed for %s', (list) => {
    expect(isClipEgressAuthorized(org, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: list })).toBe(false);
  });
  it.each(['', '   '])('never authorizes an empty tenant', (organizationId) => {
    expect(
      isClipEgressAuthorized(organizationId, {
        CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: ' , ',
      }),
    ).toBe(false);
  });
});

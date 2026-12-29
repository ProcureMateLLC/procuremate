import { describe, it, expect } from 'vitest';
import {
  BODY_LIMIT_DEFAULT,
  BODY_LIMIT_UPLOAD,
  bodyLimitForRequest,
  exceedsBodyLimit,
  isUploadPath,
} from '../body-limit';

describe('isUploadPath', () => {
  it('names the routes that take large JSON bodies by path', () => {
    expect(isUploadPath('/api/agent/recognize')).toBe(true);
    expect(isUploadPath('/api/inventory/photo-scan')).toBe(true);
  });

  it('leaves every other route on the JSON default', () => {
    expect(isUploadPath('/api/inventory')).toBe(false);
    expect(isUploadPath('/api/agent/cameras')).toBe(false);
  });
});

describe('bodyLimitForRequest', () => {
  it('defaults JSON routes to the small (1 MB) cap', () => {
    expect(bodyLimitForRequest('/api/inventory', 'application/json')).toBe(BODY_LIMIT_DEFAULT);
  });

  it('lifts the cap for multipart uploads regardless of path', () => {
    expect(bodyLimitForRequest('/api/whatever', 'multipart/form-data; boundary=x')).toBe(
      BODY_LIMIT_UPLOAD,
    );
  });

  it('lifts the cap for base64-in-JSON upload routes by path', () => {
    expect(bodyLimitForRequest('/api/agent/results', 'application/json')).toBe(BODY_LIMIT_UPLOAD);
  });

  it("lifts the cap for the helper's reach clip, which the recognizer bounds itself", () => {
    expect(bodyLimitForRequest('/api/agent/recognize', 'application/json')).toBe(BODY_LIMIT_UPLOAD);
  });

  it('keeps camera routes on the small cap now that no camera route takes a frame', () => {
    expect(bodyLimitForRequest('/api/cameras/abc', 'application/json')).toBe(BODY_LIMIT_DEFAULT);
  });
});

describe('exceedsBodyLimit', () => {
  const base = { pathname: '/api/inventory', contentType: 'application/json' as string | null };

  it('rejects a JSON body over 1 MB', () => {
    expect(
      exceedsBodyLimit({ ...base, method: 'POST', contentLength: String(BODY_LIMIT_DEFAULT + 1) }),
    ).toBe(true);
  });

  it('allows a JSON body at the limit', () => {
    expect(
      exceedsBodyLimit({ ...base, method: 'POST', contentLength: String(BODY_LIMIT_DEFAULT) }),
    ).toBe(false);
  });

  it('allows a 4 MB multipart upload', () => {
    expect(
      exceedsBodyLimit({
        method: 'POST',
        pathname: '/api/invoices/extract',
        contentType: 'multipart/form-data',
        contentLength: String(4_000_000),
      }),
    ).toBe(false);
  });

  it('ignores GET (no body) and missing/invalid Content-Length', () => {
    expect(exceedsBodyLimit({ ...base, method: 'GET', contentLength: String(9_000_000) })).toBe(
      false,
    );
    expect(exceedsBodyLimit({ ...base, method: 'POST', contentLength: null })).toBe(false);
    expect(exceedsBodyLimit({ ...base, method: 'POST', contentLength: 'not-a-number' })).toBe(
      false,
    );
  });
});

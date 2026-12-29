import { describe, it, expect } from 'vitest';
import { REQUEST_ID_HEADER, readOrCreateRequestId } from '@/lib/observability/request-id';

function headers(init: Record<string, string> = {}): Headers {
  return new Headers(init);
}

describe('readOrCreateRequestId', () => {
  it('mints a uuid when no id is supplied', () => {
    const id = readOrCreateRequestId(headers());

    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('mints a DIFFERENT id per call', () => {
    // A constant id would silently merge unrelated requests in the log drain —
    // worse than none, because it looks like correlation.
    expect(readOrCreateRequestId(headers())).not.toBe(readOrCreateRequestId(headers()));
  });

  it('reuses a safe inbound id so an upstream can correlate', () => {
    // This is the agent -> API hop: the on-site agent stamps its own id and
    // expects to find the same value in the API's logs.
    const id = readOrCreateRequestId(headers({ [REQUEST_ID_HEADER]: 'agent-run-abc_123' }));

    expect(id).toBe('agent-run-abc_123');
  });

  // Two layers stop hostile ids, and it is worth being precise about which does
  // what. The platform's `Headers` REJECTS CR/LF outright at construction, so a
  // log-forging newline can never reach this function over HTTP. Everything
  // below is what `Headers` happily accepts and our own regex has to catch.
  it('documents that the platform rejects CR/LF before we ever see it', () => {
    expect(
      () => new Headers({ [REQUEST_ID_HEADER]: `abc${String.fromCharCode(10)}def` }),
    ).toThrow();
    expect(
      () => new Headers({ [REQUEST_ID_HEADER]: `abc${String.fromCharCode(13)}def` }),
    ).toThrow();
  });

  describe('rejects hostile ids that Headers DOES accept', () => {
    const hostile: Record<string, string> = {
      'control character': `abc${String.fromCharCode(1)}def`,
      'double quote (forges a JSON field)': 'abc"def',
      'brace (forges an object)': 'abc}{def',
      space: 'abc def',
      backslash: 'abc\\def',
      'colon (header smuggling shape)': 'abc:def',
      empty: '',
    };

    for (const [label, value] of Object.entries(hostile)) {
      it(`rejects ${label}`, () => {
        const id = readOrCreateRequestId(headers({ [REQUEST_ID_HEADER]: value }));

        expect(id).not.toBe(value);
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      });
    }
  });

  it('rejects an over-long id rather than writing it to every log line', () => {
    const long = 'a'.repeat(201);

    const id = readOrCreateRequestId(headers({ [REQUEST_ID_HEADER]: long }));

    expect(id).not.toBe(long);
    expect(id.length).toBe(36);
  });

  it('accepts an id exactly at the length ceiling', () => {
    const atLimit = 'b'.repeat(200);

    expect(readOrCreateRequestId(headers({ [REQUEST_ID_HEADER]: atLimit }))).toBe(atLimit);
  });
});

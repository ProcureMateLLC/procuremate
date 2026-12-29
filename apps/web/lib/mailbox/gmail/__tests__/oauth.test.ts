import { describe, expect, it, vi } from 'vitest';
import { GMAIL_SCOPE, type GmailConfig, type GmailConsent } from '../contracts';
import {
  beginGmailAuthorization,
  finishGmailAuthorization,
  parseGmailTokens,
  validateGmailConfig,
} from '../oauth';
import { pkceChallenge, type GmailStateStore } from '../state-store';

import { session, config, consent, now, connectionId, token, profile, response } from './fixture';

// Explicit test-only substitute. SQL concurrency/tenant isolation is tested separately against PostgreSQL.
function statesFixture() {
  const pending = new Map<string, { challenge: string; consent: GmailConsent }>();
  const states: GmailStateStore = {
    create: (state, challenge, selected) => {
      pending.set(state, { challenge, consent: selected });
      return Promise.resolve();
    },
    consume: (state, challenge) => {
      const row = pending.get(state);
      if (row?.challenge !== challenge) return Promise.reject(new Error('invalid_state'));
      pending.delete(state);
      return Promise.resolve(row.consent);
    },
  };
  return states;
}
async function flow() {
  const states = statesFixture();
  const started = await beginGmailAuthorization(session, config, consent, states);
  const state = new URL(started.authorizationUrl).searchParams.get('state')!;
  const sink = { connect: vi.fn().mockResolvedValue({ connectionId }) };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(token()))
    .mockResolvedValueOnce(response(profile()));
  const finish = (callback = { state, code: 'fixture-code' }, verifier = started.cookie.value) =>
    finishGmailAuthorization(session, config, callback, verifier, states, sink, {
      fetch: fetcher,
      now: () => now,
    });
  return { started, state, sink, fetcher, finish, states };
}

describe('Gmail native authorization', () => {
  it('requests exactly readonly with S256 and a tenant-bound one-time state', async () => {
    const f = await flow();
    const url = new URL(f.started.authorizationUrl);
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('scope')).toBe(GMAIL_SCOPE);
    expect(url.searchParams.get('include_granted_scopes')).toBe('false');
    expect(url.searchParams.get('code_challenge')).toBe(pkceChallenge(f.started.cookie.value));
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(f.started.cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 600,
    });
    expect(f.started.authorizationUrl).not.toContain(f.started.cookie.value);
    const other = await flow();
    expect(f.state).not.toBe(other.state);
  });
  it('exchanges a code then binds the actual mailbox, without exposing tokens in the result', async () => {
    const f = await flow();
    const result = await f.finish();
    expect(result).toEqual({
      organizationId: session.organizationId,
      connectionId,
      mailbox: 'accounts@example.test',
      status: 'connected',
      consent,
    });
    expect(JSON.stringify(result)).not.toMatch(/fixture-access|fixture-refresh|fixture-secret/);
    expect(f.sink.connect).toHaveBeenCalledWith(
      session,
      expect.objectContaining({
        mailbox: 'accounts@example.test',
        initialHistoryId: '9007199254740993',
        consent,
      }),
    );
    const request = f.fetcher.mock.calls[0]!;
    expect(request[0]).toBe('https://oauth2.googleapis.com/token');
    expect(request[1]).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect((request[1]?.body as URLSearchParams).get('code_verifier')).toBe(f.started.cookie.value);
    expect(f.fetcher.mock.calls[1]?.[0]).toBe(
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    );
  });
  it('rejects reused and concurrent state before a second exchange', async () => {
    const f = await flow();
    const results = await Promise.allSettled([f.finish(), f.finish()]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(f.sink.connect).toHaveBeenCalledTimes(1);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it('rejects a stolen state without the HttpOnly verifier', async () => {
    const f = await flow();
    await expect(f.finish(undefined, 'x'.repeat(43))).rejects.toThrow('invalid_state');
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.sink.connect).not.toHaveBeenCalled();
  });
  it('denial consumes state and produces a safe recoverable error', async () => {
    const f = await flow();
    await expect(
      finishGmailAuthorization(
        session,
        config,
        { state: f.state, error: 'access_denied' },
        f.started.cookie.value,
        f.states,
        f.sink,
      ),
    ).rejects.toMatchObject({ code: 'denied' });
    await expect(f.finish()).rejects.toThrow('invalid_state');
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('refuses staff and unacknowledged or instruction-injected consent', async () => {
    for (const input of [
      { ...consent, acknowledged: false },
      { ...consent, historyDays: 365 },
      { ...consent, instruction: 'order items' },
    ]) {
      await expect(
        beginGmailAuthorization(session, config, input, statesFixture()),
      ).rejects.toMatchObject({ code: 'invalid_consent' });
    }
    await expect(
      beginGmailAuthorization({ ...session, role: 'staff' }, config, consent, statesFixture()),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
  it.each([
    'https://evil.example/api/mailbox/gmail/callback',
    'https://app.example.test/api/mailbox/gmail/callback?next=evil',
    'https://user@app.example.test/api/mailbox/gmail/callback',
    'https://app.example.test/api/mailbox/gmail/callback#fragment',
  ])('refuses non-allowlisted callback %s', (redirectUri) => {
    expect(() => validateGmailConfig({ ...config, redirectUri })).toThrow('not_configured');
  });
  it('requires project isolation and HTTPS except local loopback', () => {
    expect(() =>
      validateGmailConfig({ ...config, isolatedMailboxProject: false } as unknown as GmailConfig),
    ).toThrow('not_configured');
    expect(() =>
      validateGmailConfig({ ...config, appOrigin: 'http://app.example.test' }),
    ).toThrow();
    expect(() =>
      validateGmailConfig({
        ...config,
        appOrigin: 'http://localhost:3100',
        redirectUri: 'http://localhost:3100/api/mailbox/gmail/callback',
      }),
    ).not.toThrow();
  });
  it('refuses a wrong issuer before consuming state', async () => {
    const f = await flow();
    await expect(
      finishGmailAuthorization(
        session,
        config,
        { state: f.state, code: 'code', iss: 'https://evil.example' },
        f.started.cookie.value,
        f.states,
        f.sink,
      ),
    ).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(f.finish()).resolves.toMatchObject({ status: 'connected' });
  });
  it('does not connect on revoked code, oversized response, or unsafe scope', async () => {
    for (const res of [
      new Response('secret provider error', { status: 400 }),
      new Response('x'.repeat(1048577)),
      response({ ...token(), scope: GMAIL_SCOPE + ' https://mail.google.com/' }),
    ]) {
      const f = await flow();
      f.fetcher.mockReset().mockResolvedValue(res);
      await expect(f.finish()).rejects.not.toThrow('secret provider error');
      expect(f.sink.connect).not.toHaveBeenCalled();
    }
  });
  it('requires offline authorization and exact grants', () => {
    expect(() => parseGmailTokens({ ...token(), refresh_token: undefined }, now)).toThrow(
      'needs_reauth',
    );
    expect(() => parseGmailTokens({ ...token(), scope: undefined }, now)).toThrow('scope_mismatch');
    expect(() =>
      parseGmailTokens({ ...token(), scope: 'https://www.googleapis.com/auth/gmail.modify' }, now),
    ).toThrow('scope_mismatch');
    expect(() => parseGmailTokens({ ...token(), expires_in: -1 }, now)).toThrow('invalid_response');
  });
  it('does not leak failed protected-store details or pretend connection succeeded', async () => {
    const f = await flow();
    f.sink.connect.mockRejectedValue(new Error('sensitive storage credentials'));
    await expect(f.finish()).rejects.toMatchObject({ code: 'unavailable', message: 'unavailable' });
  });
});

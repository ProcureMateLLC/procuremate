'use client';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { cloverEnvironment } from '@/lib/pos/clover/contracts';
import {
  cloverAuthorizationOrigins,
  cloverConnectionsSchema,
} from '@/lib/pos/clover/connection-contracts';

const schema = z.strictObject({
  available: z.boolean(),
  captureAvailable: z.boolean(),
  environment: cloverEnvironment.nullable(),
  connections: cloverConnectionsSchema,
});
const messages: Record<string, string> = {
  connected: 'Clover connected. Stock remains in its separately reviewed authority mode.',
  denied: 'Clover permission was declined. You can continue without connecting.',
  invalid_state:
    'This connection attempt expired or was already used. Start again in the same workspace.',
  forbidden: 'Clover authorization or workspace permission could not be verified.',
  conflict: 'This merchant connection needs review before reconnecting.',
  unavailable: 'Clover could not be connected. Try again.',
  not_configured: 'Clover connection is not available yet.',
};
async function readCloverView(signal?: AbortSignal) {
  const response = await fetch('/api/pos/clover', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('unavailable');
  const body: unknown = await response.json();
  return schema.parse((body as { data?: unknown }).data);
}
export function CloverConnection({ result }: { result?: string }) {
  const [view, setView] = useState<z.infer<typeof schema> | null>(null),
    [busy, setBusy] = useState(false),
    [ack, setAck] = useState(false),
    [days, setDays] = useState(0),
    [message, setMessage] = useState(
      result && result !== 'connected' && Object.hasOwn(messages, result) ? messages[result]! : '',
    );
  async function load() {
    setView(await readCloverView());
  }
  useEffect(() => {
    const c = new AbortController();
    void readCloverView(c.signal)
      .then((next) => {
        if (!c.signal.aborted) setView(next);
      })
      .catch(() => {
        if (!c.signal.aborted) setMessage('Clover settings could not be loaded. Try again.');
      });
    return () => c.abort();
  }, []);
  async function connect() {
    if (busy || !ack || !view?.available || !view.environment) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/pos/clover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 'clover-consent-v1',
          environment: view.environment,
          historyDays: days,
          ownAnalytics: true,
          sourceRights: true,
          acknowledged: true,
        }),
      });
      if (!response.ok) throw new Error('unavailable');
      const body: unknown = await response.json();
      const value = z
          .strictObject({ authorizationUrl: z.url() })
          .parse((body as { data?: unknown }).data),
        url = new URL(value.authorizationUrl);
      if (
        url.origin !== cloverAuthorizationOrigins[view.environment] ||
        url.pathname !== '/oauth/v2/authorize'
      )
        throw new Error('unavailable');
      window.location.assign(url.href);
    } catch {
      setMessage('Clover authorization could not start. Try again.');
      setBusy(false);
    }
  }
  async function control(id: string, action: 'pause' | 'resume' | 'disconnect' | 'retry') {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(`/api/pos/clover/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error('unavailable');
      await load();
      setMessage(
        action === 'disconnect'
          ? 'Capture stopped. Remove Procuremate in Clover to revoke the provider grant. Provider revocation is not yet verified.'
          : action === 'retry'
            ? 'A bounded retry is queued.'
            : 'Connection updated.',
      );
    } catch {
      setMessage('Clover change was not saved. Reload and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      id="clover-connection"
      className="pm-home-card space-y-3"
      aria-labelledby="clover-title"
    >
      <h3 id="clover-title" className="text-h2">
        Clover sales evidence
      </h3>
      <p>
        Read merchant, order, payment and inventory records for your workspace. New connections
        start with observation only. Exact item mapping and a reviewed count are required before
        stock activation.
      </p>
      <p>
        Captured records are retained as business evidence. Missing quantities stay unknown; sales
        are not supplier purchases. No provider payment or inventory writes are requested.
      </p>
      {message && <p role="status">{message}</p>}
      {!view ? (
        <Button
          disabled={busy}
          variant="secondary"
          onClick={() => {
            void load().catch(() => setMessage('Clover settings could not be loaded.'));
          }}
        >
          Reload Clover settings
        </Button>
      ) : (
        <>
          {!view.available ? (
            <p>
              Clover connection is not available yet. Continue with manual counts and file uploads.
            </p>
          ) : (
            <>
              <p>
                Region: {view.environment?.replaceAll('_', ' ')}. Your Clover app must grant read
                access to merchant, orders, payments and inventory.
              </p>
              <label>
                Read history{' '}
                <select
                  className="pm-input"
                  value={days}
                  onChange={(e) => setDays(Number(e.target.value))}
                  disabled={busy}
                >
                  <option value={0}>From connection onward</option>
                  <option value={30}>Previous 30 days</option>
                  <option value={90}>Previous 90 days</option>
                </select>
              </label>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={ack}
                  onChange={(e) => setAck(e.target.checked)}
                  disabled={busy}
                />
                I am authorized to connect this merchant and permit these records to be retained and
                used for this workspace’s stock and usage analysis. This does not authorize
                cross-business sharing.
              </label>
              <Button
                onClick={() => {
                  void connect();
                }}
                disabled={busy || !ack}
              >
                Connect Clover
              </Button>
            </>
          )}
          {!view.captureAvailable && view.connections.length > 0 && (
            <p>
              Automatic capture is not enabled. Your connection and retained evidence remain
              visible.
            </p>
          )}
          {view.connections.map((c) => (
            <article key={c.id} className="pm-home-card space-y-2">
              <h4>Merchant {c.merchantId}</h4>
              <p>
                {c.environment.replaceAll('_', ' ')} · {c.status.replaceAll('_', ' ')}
              </p>
              <p>
                {c.pending} pending · {c.review} need review · {c.failed} failed. History coverage
                remains unverified.
              </p>
              {c.error && (
                <p role="alert">{c.error.replaceAll('_', ' ')}. Review the connection or retry.</p>
              )}
              {c.lastSuccessAt && (
                <p>Last accepted page: {new Date(c.lastSuccessAt).toLocaleString()}</p>
              )}
              {c.status === 'revocation_pending' && (
                <p>
                  Capture has stopped. Remove Procuremate in Clover to revoke access. Provider
                  revocation still needs verification; reconnect is held.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {c.status === 'active' && (
                  <>
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => {
                        void control(c.id, 'pause');
                      }}
                    >
                      Pause
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busy || !view.captureAvailable}
                      onClick={() => {
                        void control(c.id, 'retry');
                      }}
                    >
                      Retry capture
                    </Button>
                  </>
                )}
                {c.status === 'paused' && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      void control(c.id, 'resume');
                    }}
                  >
                    Resume
                  </Button>
                )}
                {!['revocation_pending', 'disconnected'].includes(c.status) && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      void control(c.id, 'disconnect');
                    }}
                  >
                    Disconnect
                  </Button>
                )}
              </div>
            </article>
          ))}
          <a className="pm-back-link" href="#pos-shadow-heading">
            Review POS observations and exact item mappings
          </a>
        </>
      )}
    </section>
  );
}

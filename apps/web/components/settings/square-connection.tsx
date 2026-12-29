'use client';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import {
  squareBindingSchema,
  squareOrigins as squareAuthorizationOrigins,
} from '@/lib/pos/square/contracts';
import { squareConnectionsSchema } from '@/lib/pos/square/connection-contracts';

const schema = z.strictObject({
  available: z.boolean(),
  captureAvailable: z.boolean(),
  environment: squareBindingSchema.shape.environment.nullable(),
  connections: squareConnectionsSchema,
});
const messages: Record<string, string> = {
  connected: 'Square connected. Stock remains in its separately reviewed authority mode.',
  denied: 'Square permission was declined. You can continue without connecting.',
  invalid_state:
    'This connection attempt expired or was already used. Start again in the same workspace.',
  forbidden: 'Square authorization or workspace permission could not be verified.',
  conflict: 'This merchant connection needs review before reconnecting.',
  unavailable: 'Square could not be connected. Try again.',
  not_configured: 'Square connection is not available yet.',
};
async function readSquareView(signal?: AbortSignal) {
  const response = await fetch('/api/pos/square', { cache: 'no-store', signal });
  if (!response.ok) throw new Error('unavailable');
  const body: unknown = await response.json();
  return schema.parse((body as { data?: unknown }).data);
}
export function SquareConnection({ result }: { result?: string }) {
  const [view, setView] = useState<z.infer<typeof schema> | null>(null),
    [busy, setBusy] = useState(false),
    [ack, setAck] = useState(false),
    [days, setDays] = useState(0),
    [locations, setLocations] = useState(''),
    [message, setMessage] = useState(
      result && result !== 'connected' && Object.hasOwn(messages, result) ? messages[result]! : '',
    );
  async function load() {
    setView(await readSquareView());
  }
  useEffect(() => {
    const c = new AbortController();
    void readSquareView(c.signal)
      .then((next) => {
        if (!c.signal.aborted) setView(next);
      })
      .catch(() => {
        if (!c.signal.aborted) setMessage('Square settings could not be loaded. Try again.');
      });
    return () => c.abort();
  }, []);
  async function connect() {
    if (busy || !ack || !view?.available || !view.environment) return;
    const selected = squareBindingSchema.shape.locationIds.safeParse(
      locations.split(/[\s,]+/).filter(Boolean),
    );
    if (!selected.success) {
      setMessage('Enter one to ten unique Square location IDs.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/pos/square', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 'square-consent-v1',
          environment: view.environment,
          historyDays: days,
          locationIds: selected.data,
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
        url.origin !== squareAuthorizationOrigins[view.environment] ||
        url.pathname !== '/oauth2/authorize'
      )
        throw new Error('unavailable');
      window.location.assign(url.href);
    } catch {
      setMessage('Square authorization could not start. Try again.');
      setBusy(false);
    }
  }
  async function control(id: string, action: 'pause' | 'resume' | 'disconnect' | 'retry') {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(`/api/pos/square/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error('unavailable');
      await load();
      setMessage(
        action === 'disconnect'
          ? 'Capture stopped and Square access revoked. Retained business evidence remains available.'
          : action === 'retry'
            ? 'A bounded retry is queued.'
            : 'Connection updated.',
      );
    } catch {
      setMessage('Square change was not saved. Reload and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      id="square-connection"
      className="pm-home-card space-y-3"
      aria-labelledby="square-title"
    >
      <h3 id="square-title" className="text-h2">
        Square sales evidence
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
            void load().catch(() => setMessage('Square settings could not be loaded.'));
          }}
        >
          Reload Square settings
        </Button>
      ) : (
        <>
          {!view.available ? (
            <p>
              Square connection is not available yet. Continue with manual counts and file uploads.
            </p>
          ) : (
            <>
              <p>
                Environment: {view.environment}. Your Square app must grant read access to merchant,
                orders, payments and inventory.
              </p>
              <label>
                Square location IDs
                <input
                  className="pm-input"
                  value={locations}
                  onChange={(e) => setLocations(e.target.value)}
                  disabled={busy}
                  placeholder="One to ten location IDs, separated by commas"
                />
              </label>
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
                disabled={busy || !ack || !locations.trim()}
              >
                Connect Square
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
                {c.environment} · {c.status.replaceAll('_', ' ')} · Locations:{' '}
                {c.locationIds.join(', ')}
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
                  Capture has stopped. Square revocation has not finished. Retry revocation before
                  reconnecting.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {c.status === 'revocation_pending' && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      void control(c.id, 'retry');
                    }}
                  >
                    Retry revocation
                  </Button>
                )}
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

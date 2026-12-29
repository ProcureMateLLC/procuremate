'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { GmailSyncStatus } from './gmail-sync-status';
import {
  gmailConsentDisclosure,
  gmailConnectionsSchema,
  type GmailConnections,
  type GmailConsent,
} from '@/lib/mailbox/gmail/contracts';

const viewSchema = z.strictObject({ available: z.boolean(), connections: gmailConnectionsSchema });
async function readGmailView(optional: boolean, signal?: AbortSignal) {
  const response = await fetch('/api/mailbox/gmail', { cache: 'no-store', signal });
  if (response.status === 403 && optional) return null;
  if (!response.ok) throw new Error('unavailable');
  const body: unknown = await response.json();
  return viewSchema.parse((body as { data?: unknown }).data);
}
const resultMessages: Record<string, string> = {
  connected: 'Gmail connected. Your selected mailbox and permissions are saved.',
  denied: 'Google permission was declined. You can try again or upload a file.',
  invalid_state:
    'This connection attempt expired or was already used. Start a new one while signed in to the same workspace.',
  needs_reauth: 'Google authorization needs to be renewed. Connect again.',
  scope_mismatch:
    'Google did not grant the required read-only permission. Connect again and review the permission.',
  forbidden: 'You need an active owner or manager account in this workspace.',
  unavailable: 'Gmail could not be connected. Try again or upload a file.',
  not_configured: 'Gmail connection is not available yet. You can upload a file instead.',
};
const statuses: Record<GmailConnections[number]['status'], string> = {
  pending: 'Authorization incomplete — connect again',
  active: 'Connected',
  paused: 'Paused',
  needs_reauth: 'Reconnect required',
  revocation_pending: 'Stopped — Google revocation pending',
  disconnected: 'Disconnected',
};

export function GmailMailbox({
  optional = false,
  result,
}: {
  optional?: boolean;
  result?: string;
}) {
  const [view, setView] = useState<z.infer<typeof viewSchema> | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [message, setMessage] = useState(
    result && result !== 'connected' && Object.hasOwn(resultMessages, result)
      ? resultMessages[result]!
      : '',
  );
  const [folders, setFolders] = useState<GmailConsent['folders']>('inbox');
  const [historyDays, setHistoryDays] = useState<GmailConsent['historyDays']>(0);
  const [acknowledged, setAcknowledged] = useState(false);

  async function load() {
    try {
      const next = await readGmailView(optional);
      if (next === null) setHidden(true);
      else setView(next);
      setUnavailable(false);
    } catch {
      setUnavailable(true);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void readGmailView(optional, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        if (next === null) setHidden(true);
        else setView(next);
        setUnavailable(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnavailable(true);
      });
    return () => controller.abort();
  }, [optional]);

  async function connect() {
    if (busy || !acknowledged || !view?.available) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/mailbox/gmail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 'gmail-consent-v1',
          folders,
          historyDays,
          purpose: 'invoice_and_order_evidence',
          retention: 'transient_body_retained_business_evidence',
          acknowledged: true,
        }),
      });
      if (!response.ok) throw new Error('unavailable');
      const body: unknown = await response.json();
      const parsed = z
        .strictObject({ authorizationUrl: z.string().url() })
        .parse((body as { data?: unknown }).data);
      const url = new URL(parsed.authorizationUrl);
      if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth')
        throw new Error('unavailable');
      window.location.assign(url.href);
    } catch {
      setMessage('Could not start Gmail authorization. Try again or upload a file.');
      setBusy(false);
    }
  }
  async function control(id: string, action: 'pause' | 'resume' | 'disconnect') {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(`/api/mailbox/gmail/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) throw new Error('unavailable');
      const body: unknown = await response.json();
      const status = z
        .object({ status: z.string() })
        .parse((body as { data?: unknown }).data).status;
      setMessage(
        status === 'disconnected_revoke_pending'
          ? 'New imports are stopped. Google revocation is still pending; use Disconnect again to retry.'
          : action === 'disconnect'
            ? 'Mailbox disconnected. Your verified business records are retained.'
            : action === 'pause'
              ? 'Mailbox capture paused.'
              : 'Mailbox connection resumed.',
      );
      await load();
    } catch {
      setMessage('Could not change the mailbox. Reload settings and try again.');
    } finally {
      setBusy(false);
    }
  }
  if (hidden) return null;
  const notice =
    message ||
    (result === 'connected' &&
    view?.connections.some((connection) => connection.status === 'active')
      ? resultMessages.connected
      : '');
  return (
    <section
      id="gmail-mailbox"
      className="pm-home-card space-y-3"
      aria-labelledby="gmail-mailbox-title"
    >
      <h3 id="gmail-mailbox-title" className="text-h3">
        {optional ? 'Optional: connect your business email' : 'Business email'}
      </h3>
      <p className="text-body-sm">
        Keep invoice and order evidence with your purchasing records. Connecting does not confirm
        purchases, prove payment, or receive stock.
      </p>
      {unavailable ? (
        <p role="alert">
          Mailbox settings could not be loaded.{' '}
          <Button variant="link" onClick={() => void load()}>
            Try again
          </Button>
        </p>
      ) : !view ? (
        <p role="status">Loading mailbox settings…</p>
      ) : (
        <>
          {view.connections.map((connection) => (
            <div className="pm-home-row space-y-2" key={connection.connectionId}>
              <p>
                <strong>{connection.mailbox}</strong> — {statuses[connection.status]}
              </p>
              <p className="text-body-sm">
                {connection.consent.folders === 'inbox' ? 'Inbox' : 'All mail'};{' '}
                {connection.consent.historyDays === 0
                  ? 'new evidence only'
                  : `${connection.consent.historyDays} days of selected history`}
                .
              </p>
              {connection.status === 'active' && (
                <p className="text-body-sm">
                  Connection authorization is saved. Selected evidence can be checked below when
                  capture is available. Every purchase still requires review.
                </p>
              )}
              <GmailSyncStatus
                id={connection.connectionId}
                active={connection.status === 'active'}
              />
              <div className="flex flex-wrap gap-2">
                {connection.status === 'active' && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void control(connection.connectionId, 'pause')}
                  >
                    Pause
                  </Button>
                )}
                {connection.status === 'paused' && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void control(connection.connectionId, 'resume')}
                  >
                    Resume
                  </Button>
                )}
                {connection.status !== 'disconnected' && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void control(connection.connectionId, 'disconnect')}
                  >
                    {connection.status === 'revocation_pending'
                      ? 'Retry Google revocation'
                      : 'Disconnect'}
                  </Button>
                )}
              </div>
            </div>
          ))}
          {!view.available ? (
            <p className="text-body-sm">
              Gmail connection is not available yet. You can upload purchase records now and connect
              later.
            </p>
          ) : (
            <>
              <p className="text-body-sm">{gmailConsentDisclosure.grant}</p>
              <p className="text-body-sm">{gmailConsentDisclosure.purpose}</p>
              <p className="text-body-sm">{gmailConsentDisclosure.retention}</p>
              <p className="text-body-sm">{gmailConsentDisclosure.disconnect}</p>
              <div className="flex flex-wrap gap-3">
                <label className="text-body-sm">
                  Folders{' '}
                  <select
                    aria-label="Mailbox folders"
                    className="pm-select"
                    value={folders}
                    disabled={busy}
                    onChange={(e) => setFolders(e.target.value === 'inbox' ? 'inbox' : 'all_mail')}
                  >
                    <option value="inbox">Inbox</option>
                    <option value="all_mail">All mail</option>
                  </select>
                </label>
                <label className="text-body-sm">
                  History{' '}
                  <select
                    aria-label="Mailbox history"
                    className="pm-select"
                    value={historyDays}
                    disabled={busy}
                    onChange={(e) =>
                      setHistoryDays(
                        e.target.value === '90' ? 90 : e.target.value === '30' ? 30 : 0,
                      )
                    }
                  >
                    <option value={0}>New evidence only</option>
                    <option value={30}>Past 30 days</option>
                    <option value={90}>Past 90 days</option>
                  </select>
                </label>
              </div>
              <label className="flex gap-2 text-body-sm">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  disabled={busy}
                  onChange={(e) => setAcknowledged(e.target.checked)}
                />
                I am authorized to connect this business mailbox and approve this use and retention
                of its evidence.
              </label>
              <Button disabled={busy || !acknowledged} onClick={() => void connect()}>
                Connect Gmail / Google Workspace
              </Button>
            </>
          )}
        </>
      )}
      {notice && (
        <p role="status" className="text-body-sm">
          {notice}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <Link className="pm-back-link" href="/reports/spend">
          Upload purchase records instead
        </Link>
        {optional && (
          <Button variant="secondary" onClick={() => setHidden(true)}>
            Skip email for now
          </Button>
        )}
      </div>
    </section>
  );
}

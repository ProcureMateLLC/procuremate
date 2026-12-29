'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  isOrderableRetailer,
  retailerLabel,
  SUPPORTED_RETAILERS,
  type RetailerKey,
} from '@/lib/ordering/retailer';
import { looksLikeOneTimeCode, ONE_TIME_CODE_MESSAGE } from '@/lib/ordering/totp-secret';

export interface ConnectionView {
  id: string;
  retailer: string;
  status: 'active' | 'needs_reauth' | 'disabled';
  lastVerifiedAt: string | null;
}

interface Retailer {
  key: RetailerKey;
  label: string;
  /** Brand colour for the store avatar. */
  color: string;
}

// Brand colour for each store's avatar — the only per-store fact that is purely
// presentational, so it is the only one this file owns. A Record keyed by
// RetailerKey means adding a store to lib/ordering is a compile error here until
// it has a colour, rather than a store that silently never renders a card.
const BRAND_COLORS: Record<RetailerKey, string> = {
  amazon: '#ff9900',
  walmart: '#0071dc',
  homedepot: '#f96302',
  partstown: '#c8102e',
  wayfair: '#7f187f',
  ebay: '#0064d2',
};

// Derived from SUPPORTED_RETAILERS, never restated: the grid offers exactly the
// stores the rail can reach, in lib/ordering's declaration order. Listing them
// again here is how a store ends up connectable-but-unbuyable, or buyable with
// nowhere to connect it.
const RETAILERS: Retailer[] = SUPPORTED_RETAILERS.map((key) => ({
  key,
  label: retailerLabel(key),
  color: BRAND_COLORS[key],
}));

function initials(label: string): string {
  return label
    .replace(/[^A-Za-z]/g, '')
    .slice(0, 2)
    .toUpperCase();
}

export function RetailerConnections({
  connections,
  enabled,
  testMode,
  reconnect = null,
}: {
  connections: ConnectionView[];
  enabled: boolean;
  testMode: boolean;
  /** `?reconnect=<store>`: a failed order's "Reconnect store" opens that store's form. */
  reconnect?: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const reconnectKey = reconnect && isOrderableRetailer(reconnect) ? reconnect : null;

  // Which store's connect form is open, and its field state.
  const [openKey, setOpenKey] = useState<string | null>(reconnectKey);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);

  const byRetailer = new Map(connections.map((c) => [c.retailer, c]));

  const resetForm = () => {
    setEmail('');
    setPassword('');
    setTotp('');
  };

  const openForm = (key: string) => {
    resetForm();
    setOpenKey((prev) => (prev === key ? null : key));
  };

  const connect = async (retailer: Retailer) => {
    if (!email || !password) {
      toast.error('Enter the email and password for your store account.');
      return;
    }
    if (looksLikeOneTimeCode(totp)) {
      toast.error(ONE_TIME_CODE_MESSAGE);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/ordering/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          retailer: retailer.key,
          email,
          password,
          ...(totp.trim() ? { totpSecret: totp.trim() } : {}),
        }),
      });
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        toast.error(json.error?.message ?? 'Could not connect that account.');
        return;
      }
      toast.success(`${retailer.label} connected — your team can order without logging in again.`);
      resetForm();
      setOpenKey(null);
      router.refresh();
    } catch {
      toast.error('Network problem connecting the account. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (conn: ConnectionView, label: string) => {
    const ok = await confirm({
      title: `Disconnect ${label}?`,
      description:
        'Your team will need to reconnect this store before ordering from it again. Existing orders are unaffected.',
      confirmLabel: 'Disconnect',
      destructive: true,
    });
    if (!ok) return;
    try {
      const res = await fetch(`/api/ordering/connections/${conn.id}`, { method: 'DELETE' });
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        toast.error(json.error?.message ?? 'Could not disconnect.');
        return;
      }
      toast.success(`Disconnected ${label}.`);
      router.refresh();
    } catch {
      toast.error('Network problem. Try again.');
    }
  };

  if (!enabled) {
    return (
      <div className="pm-home-card">
        <h3 className="restock-modal-title">Your stores</h3>
        <div className="restock-modal-empty">
          In-platform ordering isn’t switched on for this workspace yet. Once it’s enabled you’ll
          connect your store accounts here and order without leaving ProcureMate.
        </div>
      </div>
    );
  }

  return (
    <div className="pm-home-card">
      <h3 className="restock-modal-title">Your stores</h3>
      <p className="text-body-sm text-ink-2">
        Connect the stores you already have accounts with. You log in once — we keep the account
        linked so your team can order low items in one click, on your own account and payment
        method, without signing in every time. Your password goes straight to our ordering provider;
        ProcureMate never stores it.
      </p>

      {testMode ? (
        <div className="pm-pill is-warn store-testmode">
          Test mode — connections and orders use each store’s sandbox, not the real thing.
        </div>
      ) : null}

      <div className="store-grid">
        {RETAILERS.map((r) => {
          const conn = byRetailer.get(r.key);
          const connected = conn?.status === 'active';
          const needsReauth = conn?.status === 'needs_reauth' || conn?.status === 'disabled';
          const isOpen = openKey === r.key;

          return (
            <div key={r.key} className={`store-card ${connected ? 'is-connected' : ''}`}>
              <div className="store-card-head">
                <span className="store-avatar" style={{ background: r.color }} aria-hidden>
                  {initials(r.label)}
                </span>
                <div className="store-card-main">
                  <div className="store-card-name">{r.label}</div>
                  <div className="store-card-status">
                    {connected ? (
                      <span className="store-status-ok">● Connected</span>
                    ) : needsReauth ? (
                      <span className="store-status-warn">● Needs reconnecting</span>
                    ) : (
                      <span className="store-status-off">Not connected</span>
                    )}
                  </div>
                </div>
                {connected && conn ? (
                  <>
                    {/* "Connected" is not a live check: nothing moves a store to
                        needs-reconnecting when its sign-in stops working, so a
                        connected store can always be signed in to again. */}
                    <button
                      type="button"
                      className="pm-btn is-sm is-ghost"
                      onClick={() => openForm(r.key)}
                    >
                      {isOpen ? 'Cancel' : 'Sign in again'}
                    </button>
                    <button
                      type="button"
                      className="pm-btn is-sm"
                      onClick={() => void disconnect(conn, r.label)}
                    >
                      Disconnect
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={`pm-btn is-sm ${isOpen ? '' : 'is-primary'}`}
                    onClick={() => openForm(r.key)}
                  >
                    {isOpen ? 'Cancel' : needsReauth ? 'Reconnect' : 'Connect'}
                  </button>
                )}
              </div>

              {isOpen ? (
                <div className="store-connect-form">
                  {reconnectKey === r.key && connected ? (
                    <p className="text-body-sm text-ink-2">
                      {r.label} couldn’t sign in to your account on a recent order. Enter your
                      current {r.label} sign-in to reconnect it.
                    </p>
                  ) : null}
                  <input
                    className="restock-shipto-select"
                    type="email"
                    autoComplete="off"
                    placeholder={`${r.label} account email`}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    aria-label={`${r.label} account email`}
                  />
                  <input
                    className="restock-shipto-select"
                    type="password"
                    autoComplete="new-password"
                    placeholder={`${r.label} account password`}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-label={`${r.label} account password`}
                  />
                  <input
                    className="restock-shipto-select"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Authenticator setup key (secret), if you use an authenticator app"
                    value={totp}
                    onChange={(e) => setTotp(e.target.value)}
                    aria-label="Authenticator setup key (secret)"
                    aria-describedby={`totp-hint-${r.key}`}
                  />
                  <p id={`totp-hint-${r.key}`} className="text-body-sm text-ink-2">
                    Not the 6-digit code. It’s the key {r.label} showed when you set up your
                    authenticator app (often under “Can’t scan the code?”), so orders can sign in
                    without you. Leave it blank if your account doesn’t use an authenticator app.
                  </p>
                  <button
                    type="button"
                    className="restock-add-btn is-aqua"
                    disabled={busy}
                    onClick={() => void connect(r)}
                  >
                    {busy ? 'Connecting…' : `Connect ${r.label}`}
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

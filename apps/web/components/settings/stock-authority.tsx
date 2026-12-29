'use client';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { stockControlsSchema, type StockControls } from '@/lib/inventory/stock-authority';

async function read(after: string | null, signal?: AbortSignal) {
  const response = await fetch(`/api/inventory/authority${after ? `?after=${after}` : ''}`, {
    cache: 'no-store',
    signal,
  });
  if (!response.ok)
    throw new Error('Stock controls could not be loaded. Reload this page to retry.');
  const body: unknown = await response.json();
  return stockControlsSchema.parse((body as { data?: unknown }).data);
}
export function StockAuthorityControls() {
  const [view, setView] = useState<StockControls | null>(null),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false),
    [cursor, setCursor] = useState<string | null>(null),
    [connectionId, setConnection] = useState(''),
    [itemId, setItem] = useState(''),
    [mode, setMode] = useState<'movement_derived' | 'upstream_count_reconciled'>(
      'movement_derived',
    ),
    [catalogId, setCatalog] = useState(''),
    [variantKey, setVariant] = useState(''),
    [fromUnit, setUnit] = useState(''),
    [numerator, setNumerator] = useState(''),
    [denominator, setDenominator] = useState(''),
    [quantity, setQuantity] = useState(''),
    [asOf, setAsOf] = useState(''),
    [watermark, setWatermark] = useState(''),
    [evidence, setEvidence] = useState(''),
    [independent, setIndependent] = useState(false),
    [uncertain, setUncertain] = useState(false),
    [editMapping, setEditMapping] = useState(false),
    [receiptId, setReceiptId] = useState(''),
    [receivedQuantity, setReceivedQuantity] = useState(''),
    [receiptIncluded, setReceiptIncluded] = useState(false);
  const pending = useRef<Record<string, unknown> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void read(cursor, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setView(next);
          setError('');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError('Stock controls could not be loaded. Reload this page to retry.');
      });
    return () => controller.abort();
  }, [cursor]);
  const item = view?.items.find((i) => i.id === itemId),
    mapping = item?.mappings.find((m) => m.connectionId === connectionId),
    source = view?.connections.find((c) => c.id === connectionId);
  async function send(body: Record<string, unknown>) {
    if (busy) return;
    if (pending.current && !uncertain) return;
    pending.current ??= body;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/inventory/authority', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pending.current),
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        if (response.status < 500) {
          pending.current = null;
          setUncertain(false);
        }
        const detail = (result as { error?: { message?: string } }).error?.message;
        throw new Error(detail ?? 'The change could not be confirmed. Retry the pending request.');
      }
      if (pending.current?.operation === 'map') setEditMapping(false);
      pending.current = null;
      setUncertain(false);
      setMessage('Saved. Stock history and source cutoffs are retained.');
      try {
        setView(await read(cursor));
      } catch {
        setError('Saved, but the updated count could not be loaded. Reload this page.');
      }
    } catch (reason) {
      setUncertain(pending.current !== null);
      setError(reason instanceof Error ? reason.message : 'The change could not be confirmed.');
    } finally {
      setBusy(false);
    }
  }
  function control(action: 'shadow' | 'activate' | 'pause' | 'recount' | 'non_sale') {
    let at: string;
    try {
      at = new Date(asOf).toISOString();
    } catch {
      at = '';
    }
    const input = {
      requestId: crypto.randomUUID(),
      action,
      connectionId,
      itemId,
      mode: item?.authority?.mode ?? mode,
      ...(['activate', 'recount'].includes(action)
        ? { quantity, asOf: at, watermark, evidence }
        : {}),
      ...(action === 'non_sale'
        ? { quantity, asOf: at, evidence, kind: 'waste', independentRemoval: independent }
        : {}),
    };
    void send({ operation: 'control', input });
  }
  function reconcileReceipt() {
    let at: string;
    try {
      at = new Date(asOf).toISOString();
    } catch {
      at = '';
    }
    void send({
      operation: 'receive',
      input: {
        requestId: crypto.randomUUID(),
        connectionId,
        recommendationId: receiptId,
        receivedQuantity,
        quantity,
        asOf: at,
        watermark,
        evidence,
        receiptIncludedInCount: receiptIncluded,
      },
    });
  }
  return (
    <section className="pm-home-card space-y-4" aria-labelledby="stock-authority-title">
      <h2 id="stock-authority-title">Stock reconciliation</h2>
      <p>
        POS imports start in shadow mode. A verified full-pool count and source cutoff are required
        before sales affect stock. Invoices and payments do not add stock.
      </p>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {uncertain && (
        <Button
          disabled={busy}
          onClick={() => {
            if (pending.current) void send(pending.current);
          }}
        >
          Retry pending request
        </Button>
      )}
      {!view && !error && <p>Loading stock controls…</p>}
      {view?.connections.length === 0 && (
        <p>
          Connect an approved POS and import its shadow history before verifying product mappings.
          Existing counts and manual receiving remain available.
        </p>
      )}
      {view && view.connections.length > 0 && (
        <fieldset disabled={busy || uncertain} className="space-y-3">
          {view.issues.length > 0 && (
            <div role="status">
              <p>
                Stock events need reconciliation. Pause and correct mappings if needed, then confirm
                a complete count with a current source cutoff. Original history is retained.
              </p>
              <ul>
                {view.issues.map((issue) => (
                  <li key={issue.intakeId}>
                    {issue.objectId}: {issue.reason.replaceAll('_', ' ')}
                  </li>
                ))}
              </ul>
              {view.issues.length === 100 && <p>Showing the first 100 unresolved events.</p>}
            </div>
          )}
          {!view.activationAvailable && (
            <p>
              Stock activation is unavailable until provider verification and separate rollout
              authorization. You can review mappings and pause existing authority.
            </p>
          )}
          <label className="block">
            POS connection
            <select
              aria-label="POS connection"
              className="pm-input"
              value={connectionId}
              onChange={(e) => {
                setConnection(e.target.value);
                setEditMapping(false);
                setIndependent(false);
              }}
            >
              <option value="">Choose a connection</option>
              {view.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.provider} · {c.status} · {c.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            Stock product
            <select
              aria-label="Stock product"
              className="pm-input"
              value={itemId}
              onChange={(e) => {
                setItem(e.target.value);
                setQuantity('');
                setIndependent(false);
                setEditMapping(false);
              }}
            >
              <option value="">Choose the exact product and pool</option>
              {view.items.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} · {i.quantity} {i.unit}
                </option>
              ))}
            </select>
          </label>
          {view.next && (
            <Button
              variant="secondary"
              onClick={() => {
                setCursor(view.next);
                setItem('');
              }}
            >
              More stock products
            </Button>
          )}
          {cursor && (
            <Button
              variant="secondary"
              onClick={() => {
                setCursor(null);
                setItem('');
              }}
            >
              First stock products
            </Button>
          )}
          {item && connectionId && (
            <>
              <p>
                Current stock: {item.quantity} {item.unit}. Authority:{' '}
                {item.authority?.state ?? 'not activated'}.
              </p>
              {item.authority?.mode === 'upstream_count_reconciled' && (
                <p>
                  Upstream counts determine this pool. Manual receiving stays pending until it can
                  be reconciled with the source count; it cannot add a second stock effect.
                </p>
              )}
              {item.authority?.asOf && (
                <p>
                  Count cutoff: {item.authority.asOf}. Watermark: {item.authority.watermark}.
                </p>
              )}
              {mapping && !editMapping && (
                <p>
                  Verified mapping: {mapping.catalogId} / {mapping.variantKey};{' '}
                  {mapping.denominator} {mapping.fromUnit} = {mapping.numerator} {item.unit}.
                </p>
              )}
              {mapping && item.authority?.state === 'paused' && !editMapping && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setCatalog(mapping.catalogId);
                    setVariant(mapping.variantKey);
                    setUnit(mapping.fromUnit);
                    setNumerator(mapping.numerator);
                    setDenominator(mapping.denominator);
                    setEditMapping(true);
                  }}
                >
                  Correct paused mapping
                </Button>
              )}
              {(!mapping || editMapping) && (
                <>
                  <label className="block">
                    POS catalog ID
                    <Input value={catalogId} onChange={(e) => setCatalog(e.target.value)} />
                  </label>
                  <label className="block">
                    Exact variant key
                    <Input value={variantKey} onChange={(e) => setVariant(e.target.value)} />
                  </label>
                  <label className="block">
                    POS counting unit
                    <Input value={fromUnit} onChange={(e) => setUnit(e.target.value)} />
                  </label>
                  <label className="block">
                    Number of POS units
                    <Input
                      inputMode="numeric"
                      value={denominator}
                      onChange={(e) => setDenominator(e.target.value)}
                    />
                  </label>
                  <label className="block">
                    Equivalent stock units ({item.unit})
                    <Input
                      inputMode="numeric"
                      value={numerator}
                      onChange={(e) => setNumerator(e.target.value)}
                    />
                  </label>
                </>
              )}
              <label className="block">
                Verification evidence
                <Input
                  value={evidence}
                  onChange={(e) => setEvidence(e.target.value)}
                  placeholder="How the exact product, units or physical count were verified"
                />
              </label>
              {(!mapping || editMapping) && (
                <Button
                  onClick={() =>
                    void send({
                      operation: 'map',
                      input: {
                        connectionId,
                        itemId,
                        catalogId,
                        variantKey,
                        fromUnit,
                        numerator,
                        denominator,
                        evidence,
                      },
                    })
                  }
                >
                  Save verified mapping
                </Button>
              )}
              {mapping && (
                <>
                  {!item.authority && (
                    <label className="block">
                      Stock authority
                      <select
                        aria-label="Stock authority"
                        className="pm-input"
                        value={mode}
                        onChange={(e) => setMode(e.target.value as typeof mode)}
                      >
                        <option value="movement_derived">Unique sales and physical returns</option>
                        <option value="upstream_count_reconciled">
                          Verified upstream stock counts
                        </option>
                      </select>
                    </label>
                  )}
                  {!item.authority && (
                    <Button variant="secondary" onClick={() => control('shadow')}>
                      Keep in shadow mode
                    </Button>
                  )}
                  {item.authority && (
                    <Button variant="secondary" onClick={() => control('pause')}>
                      Pause stock effects
                    </Button>
                  )}
                  <label className="block">
                    Complete count or distinct removal quantity
                    <Input
                      inputMode="numeric"
                      value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                    />
                  </label>
                  <label className="block">
                    Observed at (your local time)
                    <Input
                      type="datetime-local"
                      value={asOf}
                      onChange={(e) => setAsOf(e.target.value)}
                    />
                  </label>
                  <label className="block">
                    Provider cutoff / watermark
                    <Input value={watermark} onChange={(e) => setWatermark(e.target.value)} />
                  </label>
                  <Button
                    disabled={!view.activationAvailable || source?.status !== 'active'}
                    onClick={() => control(item.authority?.asOf ? 'recount' : 'activate')}
                  >
                    Confirm full count and activate
                  </Button>
                  {item.authority?.mode === 'upstream_count_reconciled' &&
                    item.receipts.length > 0 && (
                      <>
                        <label className="block">
                          Pending delivery
                          <select
                            className="pm-input"
                            value={receiptId}
                            onChange={(e) => {
                              setReceiptId(e.target.value);
                              setReceiptIncluded(false);
                            }}
                          >
                            <option value="">Select the physical delivery</option>
                            {item.receipts.map((receipt) => (
                              <option key={receipt.id} value={receipt.id}>
                                {receipt.id.slice(0, 8)} · expected{' '}
                                {receipt.expectedQuantity ?? 'unknown'} {item.unit}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="block">
                          Actually received units
                          <Input
                            inputMode="numeric"
                            value={receivedQuantity}
                            onChange={(e) => setReceivedQuantity(e.target.value)}
                          />
                        </label>
                        <label className="block">
                          <input
                            type="checkbox"
                            checked={receiptIncluded}
                            onChange={(e) => setReceiptIncluded(e.target.checked)}
                          />{' '}
                          The complete count above includes this physical delivery.
                        </label>
                        <Button
                          disabled={
                            !view.activationAvailable ||
                            source?.status !== 'active' ||
                            !receiptIncluded ||
                            !item.receipts.some((r) => r.id === receiptId)
                          }
                          onClick={reconcileReceipt}
                        >
                          Reconcile receipt with full count
                        </Button>
                      </>
                    )}
                  {item.authority?.state === 'live' &&
                    item.authority.mode === 'movement_derived' && (
                      <>
                        <label className="block">
                          <input
                            type="checkbox"
                            checked={independent}
                            onChange={(e) => setIndependent(e.target.checked)}
                          />{' '}
                          I verified this is a separate physical loss, not a POS sale or a matching
                          camera/photo observation.
                        </label>
                        <Button
                          disabled={!view.activationAvailable || !independent}
                          onClick={() => control('non_sale')}
                        >
                          Record distinct stock loss
                        </Button>
                      </>
                    )}
                </>
              )}
            </>
          )}
        </fieldset>
      )}
    </section>
  );
}

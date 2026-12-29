'use client';
import { useState, type FormEvent, type ReactNode } from 'react';
import { decimalToMinor } from '@procuremate/shared-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useMounted } from '@/components/shared/use-mounted';
import {
  automaticPolicyConfigSchema,
  automaticPolicySchema,
  type AutomaticPolicy,
  type AutomaticPolicyConfig,
} from '@/lib/ordering/automatic-policy';
import type { AutomaticPolicyItem } from '@/lib/ordering/automatic-policy-load';

const limits = [
  ['currency', 'Currency code'],
  ['exponent', 'Currency decimal places (USD: 2)'],
  ['perOrderAmount', 'Maximum per order, in currency units'],
  ['periodAmount', 'Shared period limit, in currency units'],
  ['timezone', 'Budget time zone (for example America/New_York)'],
  ['maxOrdersPerPeriod', 'Maximum orders per period'],
  ['cooldownSeconds', 'Minimum seconds between orders'],
  ['maxStockAgeSeconds', 'Maximum age of stock evidence, seconds'],
  ['maxQuoteAgeSeconds', 'Maximum age of price evidence, seconds'],
  ['maxAuthorityAgeSeconds', 'Maximum age of permission checks, seconds'],
  ['maxExposureAgeSeconds', 'Maximum age of budget checks, seconds'],
] as const;
type LimitKey = (typeof limits)[number][0];
type Draft = Record<LimitKey, string> & { reset: string };
interface RuleDraft {
  inventoryItemId: string;
  variant: string;
  condition: string;
  thresholdUnits: string;
  targetUnits: string;
  maxPacks: string;
  allowedSellerIds: string;
  payerConnectionId: string;
}
const emptyRule = (): RuleDraft => ({
  inventoryItemId: '',
  variant: '',
  condition: '',
  thresholdUnits: '',
  targetUnits: '',
  maxPacks: '',
  allowedSellerIds: '',
  payerConnectionId: '',
});
function amount(minor: string, exponent: number) {
  if (!exponent) return minor;
  const s = minor.padStart(exponent + 1, '0');
  return `${s.slice(0, -exponent)}.${s.slice(-exponent)}`;
}
function draftFromConfig(c?: AutomaticPolicyConfig): Draft {
  return Object.fromEntries([
    ...limits.map(([key]) => [
      key,
      c
        ? key === 'perOrderAmount'
          ? amount(c.perOrderLimitMinor, c.exponent)
          : key === 'periodAmount'
            ? amount(c.periodLimitMinor, c.exponent)
            : String(c[key])
        : '',
    ]),
    ['reset', c?.reset ?? ''],
  ]) as Draft;
}
function rulesFromConfig(c?: AutomaticPolicyConfig): RuleDraft[] {
  return (
    c?.rules.map((r) => ({ ...r, allowedSellerIds: r.allowedSellerIds.join(', ') })) ?? [
      emptyRule(),
    ]
  );
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1 text-body-sm">
      {label}
      {children}
    </label>
  );
}
export interface AutomaticOrderPolicyProps {
  initial: AutomaticPolicy | null;
  unavailable?: boolean;
  items: AutomaticPolicyItem[];
  connections: { id: string; retailer: string; status: string }[];
  buildings: { locationId: string; name: string; complete: boolean; preview: string | null }[];
}

/** Explicit operator workflow only; no email, invoice, connection or restored draft can enable it. */
export function AutomaticOrderPolicy({
  initial,
  unavailable,
  items,
  connections,
  buildings,
}: AutomaticOrderPolicyProps) {
  const mounted = useMounted();
  const [policy, setPolicy] = useState(initial);
  const [draft, setDraft] = useState(() => draftFromConfig(initial?.config));
  const [rules, setRules] = useState(() => rulesFromConfig(initial?.config));
  const [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false),
    [consent, setConsent] = useState(false);
  const [mode, setMode] = useState(''),
    [message, setMessage] = useState(''),
    [error, setError] = useState('');
  async function send(command: unknown) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/ordering/policy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        data?: { policy?: unknown };
        error?: { message?: string };
      };
      if (!response.ok || !body.ok)
        throw Error(
          body.error?.message ?? 'Policy could not be saved. Reload before trying again.',
        );
      const saved = automaticPolicySchema.parse(body.data?.policy);
      setPolicy(saved);
      setDraft(draftFromConfig(saved.config));
      setRules(rulesFromConfig(saved.config));
      setDirty(false);
      setConsent(false);
      setMode('');
      setEditing(false);
      setMessage(
        saved.mode === 'off'
          ? 'Policy is off. Saving or editing never enables ordering.'
          : `Policy version ${saved.revision} saved in ${saved.mode} mode. Orders from this policy are not running yet.`,
      );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Policy status is unknown. Reload before continuing.',
      );
    } finally {
      setBusy(false);
    }
  }
  function editLimit(key: keyof Draft, value: string) {
    setDraft((d) => ({ ...d, [key]: value }));
    setDirty(true);
    setConsent(false);
  }
  function editRule(index: number, key: keyof RuleDraft, value: string) {
    setRules((all) => all.map((r, i) => (i === index ? { ...r, [key]: value } : r)));
    setDirty(true);
    setConsent(false);
  }
  function save(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      if (
        Object.values(draft).some((v) => !v.trim()) ||
        rules.some((r) =>
          [
            r.inventoryItemId,
            r.variant,
            r.condition,
            r.thresholdUnits,
            r.targetUnits,
            r.maxPacks,
            r.allowedSellerIds,
            r.payerConnectionId,
          ].some((v) => !v.trim()),
        )
      )
        throw Error('Complete every limit and product rule before saving.');
      const config = automaticPolicyConfigSchema.parse({
        version: 'automatic-policy-v1',
        currency: draft.currency.trim().toUpperCase(),
        exponent: Number(draft.exponent),
        perOrderLimitMinor: decimalToMinor(draft.perOrderAmount.trim(), Number(draft.exponent)),
        periodLimitMinor: decimalToMinor(draft.periodAmount.trim(), Number(draft.exponent)),
        timezone: draft.timezone.trim(),
        reset: draft.reset,
        maxOrdersPerPeriod: Number(draft.maxOrdersPerPeriod),
        cooldownSeconds: Number(draft.cooldownSeconds),
        maxStockAgeSeconds: Number(draft.maxStockAgeSeconds),
        maxQuoteAgeSeconds: Number(draft.maxQuoteAgeSeconds),
        maxAuthorityAgeSeconds: Number(draft.maxAuthorityAgeSeconds),
        maxExposureAgeSeconds: Number(draft.maxExposureAgeSeconds),
        rules: rules.map((r) => {
          const item = items.find((i) => i.id === r.inventoryItemId);
          const destination = buildings.find((b) => b.locationId === item?.destinationId);
          if (!item || !destination?.complete)
            throw Error('Choose a current item with a complete building delivery address.');
          return {
            ...r,
            productId: item.productId,
            roomId: item.roomId,
            baseUnit: item.baseUnit,
            destinationId: item.destinationId,
            allowedSellerIds: r.allowedSellerIds
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          };
        }),
      });
      void send({ action: 'save', expectedRevision: policy?.revision ?? 0, config });
    } catch (e) {
      setError(
        e instanceof Error && !('issues' in e)
          ? e.message
          : 'Check the exact amounts, target above threshold, time zone and bounded limits.',
      );
    }
  }
  if (unavailable)
    return (
      <section className="pm-home-card" aria-labelledby="automatic-policy-heading">
        <h3 id="automatic-policy-heading" className="restock-modal-title">
          Automatic ordering policy
        </h3>
        <p role="alert">
          Policy status is unavailable.{' '}
          <a href="/settings/purchasing#automatic-policy-heading">Reload policy</a> before making
          changes.
        </p>
      </section>
    );
  return (
    <section className="pm-home-card space-y-4" aria-labelledby="automatic-policy-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="automatic-policy-heading" className="restock-modal-title">
          Automatic ordering policy
        </h3>
        <span className="pm-pill">
          {!policy || policy.mode === 'off'
            ? 'Off'
            : policy.mode === 'recommend'
              ? 'Recommend'
              : 'Automatic policy enabled'}
          {policy ? ` · version ${policy.revision}` : ''}
        </span>
      </div>
      <p className="text-body-sm">
        Choose exactly what may be bought, who pays, where it ships and the most you allow. New
        policies and edits stay off until you explicitly enable them.
      </p>
      <p className="text-body-sm text-[var(--pm-ink-2)]">
        Orders from this policy are not running yet. Enabling records your limits; it does not
        connect an automatic purchasing service.
      </p>
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert">
          {error} <a href="/settings/purchasing#automatic-policy-heading">Reload policy</a>
        </p>
      )}
      {policy && (
        <div className="space-y-2 text-body-sm">
          <p>
            {policy.config.currency}{' '}
            {amount(policy.config.perOrderLimitMinor, policy.config.exponent)} maximum per order;{' '}
            {amount(policy.config.periodLimitMinor, policy.config.exponent)} shared across all rules
            per {policy.config.reset === 'calendar_day' ? 'day' : 'month'} in{' '}
            {policy.config.timezone}.
          </p>
          <ul className="space-y-1">
            {policy.config.rules.map((r) => (
              <li key={r.inventoryItemId}>
                {items.find((i) => i.id === r.inventoryItemId)?.label ?? 'Item needs verification'}{' '}
                · {r.variant} · at {r.thresholdUnits} {r.baseUnit}, replenish toward {r.targetUnits}
                ; at most {r.maxPacks} packs. Pay with{' '}
                {connections.find((c) => c.id === r.payerConnectionId)?.retailer ??
                  'account needing verification'}
                ; ship to{' '}
                {buildings.find((b) => b.locationId === r.destinationId)?.preview ??
                  'address needing verification'}
                .
              </li>
            ))}
          </ul>
          <p>
            Last changed {new Date(policy.updatedAt).toLocaleString()}. Changing the account or
            address requires a new review. Pausing does not cancel orders a store already accepted.
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy || !mounted}
          onClick={() => {
            setEditing(!editing);
            setConsent(false);
          }}
        >
          {editing ? 'Close editor' : policy ? 'Edit policy' : 'Set limits'}
        </Button>
        {policy && policy.mode !== 'off' && (
          <Button
            type="button"
            variant="destructive"
            disabled={busy || !mounted}
            onClick={() => void send({ action: 'pause', expectedRevision: policy.revision })}
          >
            Pause policy
          </Button>
        )}
      </div>
      {editing && (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={busy || !mounted} className="space-y-4">
            <legend className="font-semibold">Shared limits</legend>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {limits.map(([key, label]) => (
                <Field key={key} label={label}>
                  <Input
                    value={draft[key]}
                    required
                    onChange={(e) => editLimit(key, e.target.value)}
                    inputMode={['currency', 'timezone'].includes(key) ? 'text' : 'decimal'}
                  />
                </Field>
              ))}
              <Field label="Reset at local midnight">
                <Select
                  value={draft.reset}
                  required
                  onChange={(e) => editLimit('reset', e.target.value)}
                >
                  <option value="">Choose period</option>
                  <option value="calendar_day">Each calendar day</option>
                  <option value="calendar_month">First day of each calendar month</option>
                </Select>
              </Field>
            </div>
            <p className="text-body-sm">
              All rules share the same budget. Pending and uncertain orders still count. Changing
              limits does not clear spending or create a new replenishment need.
            </p>
            {rules.map((r, index) => {
              const item = items.find((i) => i.id === r.inventoryItemId);
              return (
                <fieldset className="space-y-3 rounded-md border p-3" key={index}>
                  <legend>Product rule {index + 1}</legend>
                  <Field label="Exact item and stock room">
                    <Select
                      value={r.inventoryItemId}
                      required
                      onChange={(e) => editRule(index, 'inventoryItemId', e.target.value)}
                    >
                      <option value="">Choose an item</option>
                      {items.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.label} ({i.baseUnit})
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <p className="text-body-sm">
                    {item
                      ? `Ships to ${buildings.find((b) => b.locationId === item.destinationId)?.preview ?? 'an incomplete address — update it above'}`
                      : 'Only existing room items with a known unit can be selected.'}
                  </p>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {(
                      [
                        ['variant', 'Exact variant / SKU'],
                        [
                          'thresholdUnits',
                          `Reorder at or below (${item?.baseUnit ?? 'base units'})`,
                        ],
                        ['targetUnits', `Target (${item?.baseUnit ?? 'base units'})`],
                        ['maxPacks', 'Maximum packs per order'],
                        ['allowedSellerIds', 'Allowed seller IDs, separated by commas'],
                      ] as const
                    ).map(([key, label]) => (
                      <Field key={key} label={label}>
                        <Input
                          required
                          value={r[key]}
                          onChange={(e) => editRule(index, key, e.target.value)}
                        />
                      </Field>
                    ))}
                    <Field label="Condition">
                      <Select
                        required
                        value={r.condition}
                        onChange={(e) => editRule(index, 'condition', e.target.value)}
                      >
                        <option value="">Choose condition</option>
                        <option value="new">New</option>
                        <option value="used">Used</option>
                        <option value="refurbished">Refurbished</option>
                      </Select>
                    </Field>
                    <Field label="Pay using store account">
                      <Select
                        required
                        value={r.payerConnectionId}
                        onChange={(e) => editRule(index, 'payerConnectionId', e.target.value)}
                      >
                        <option value="">Choose a connected account</option>
                        {connections
                          .filter((c) => c.status === 'active')
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.retailer}
                            </option>
                          ))}
                      </Select>
                    </Field>
                  </div>
                  {rules.length > 1 && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setRules((all) => all.filter((_, i) => i !== index));
                        setDirty(true);
                        setConsent(false);
                      }}
                    >
                      Remove rule {index + 1}
                    </Button>
                  )}
                </fieldset>
              );
            })}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={rules.length >= 50}
                onClick={() => {
                  setRules((all) => [...all, emptyRule()]);
                  setDirty(true);
                  setConsent(false);
                }}
              >
                Add product
              </Button>
              <Button type="submit">Save limits and turn off</Button>
            </div>
          </fieldset>
        </form>
      )}
      {policy?.mode === 'off' && !editing && !dirty && (
        <fieldset disabled={busy || !mounted} className="space-y-3">
          <legend className="font-semibold">Enable this reviewed version</legend>
          <Field label="Policy mode">
            <Select
              value={mode}
              onChange={(e) => {
                setMode(e.target.value);
                setConsent(false);
              }}
            >
              <option value="">Choose mode</option>
              <option value="recommend">Recommend — confirm every order</option>
              <option value="automatic">Automatic — qualifying orders need no extra click</option>
            </Select>
          </Field>
          <label className="flex items-start gap-2 text-body-sm">
            <input
              type="checkbox"
              checked={consent}
              disabled={!mode}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>
              {mode === 'automatic'
                ? 'I authorize automatic orders for only these products, accounts, addresses and limits, without another confirmation for each qualifying order.'
                : 'I approve these limits for recommendations. Each order will still require my confirmation.'}
            </span>
          </label>
          <Button
            type="button"
            disabled={!mode || !consent}
            onClick={() =>
              void send({
                action: 'enable',
                expectedRevision: policy.revision,
                mode,
                consent: true,
              })
            }
          >
            Enable policy
          </Button>
        </fieldset>
      )}
    </section>
  );
}

'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { formatArgusTokens } from '@procuremate/shared-types';
import { useRouter, useSearchParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { I, type IconKey } from '@/components/design/icons';
import { PageHeader } from '@/components/design/page-header';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select } from '@/components/ui/select';
import { OptimizationModeSelect } from '@/components/settings/optimization-mode-select';
import { TeamManager } from '@/components/settings/team-manager';
import { ReportBugButton } from '@/components/settings/report-bug-button';
import type { PendingInvite } from '@/lib/team/invitations-load';
import { ThemeToggle } from '@/components/design/theme-toggle';
import {
  BILLING_PLANS,
  monthlyPlanUsd,
  formatUsd,
  isBillingPlan,
  type BillingPlanId,
} from '@/lib/billing/pricing';
import { autoRenewalDisclosure, type DisclosureTiming } from '@/lib/billing/disclosure';
import { billingAction } from '@/lib/billing/billing-action';
import type { BillingStatus } from '@/lib/billing/status';
import type { OptimizationMode } from '@/lib/recommendations/reads';
import type { SavedCard } from '@/lib/stripe/payment-method';
import { SavedCardLine } from '@/components/billing/saved-card';
import { PortalButton } from '@/components/billing/portal-button';
import { CheckoutErrorBoundary } from '@/components/billing/checkout-error-boundary';
import { Skeleton } from '@/components/ui/skeleton';
import { queryKeys } from '@/lib/query-keys';

// The consent gate owns the lazy import of the Stripe panel itself, so the
// payment form is only ever fetched after the auto-renewal terms are accepted.
const LazyCheckoutWithConsent = dynamic(
  () =>
    import('@/components/billing/checkout-with-consent').then((m) => ({
      default: m.CheckoutWithConsent,
    })),
  { ssr: false, loading: () => <p style={{ fontSize: 13 }}>Loading checkout…</p> },
);

export interface Member {
  id: string;
  email: string;
  name: string | null;
  role: 'owner' | 'manager' | 'staff';
  created_at: string;
}

export interface SettingsBootstrap {
  orgName: string;
  orgRow: {
    name: string;
    address: string;
    tax_id: string;
    capacity: number;
  };
  members: Member[];
  pendingInvites: PendingInvite[];
  currentUserId: string;
  canManageTeam: boolean;
  /**
   * Owner/manager. Distinct from `canManageTeam` only in name — but these panes
   * gate on CAPABILITIES the DB enforces (vendor.manage, settings.write), which
   * staff lost in 20260728012910, so the flag reads for what it actually gates.
   * Without it staff saw vendor / optimization / threshold controls that 403 on
   * click.
   */
  canManageOrg: boolean;
  /**
   * Owners only. `remove_member` (migration 0111) is owner-gated even though
   * managers are otherwise equal in power, so a manager shown a Remove button
   * only ever gets a raw "forbidden: only owners can remove members".
   */
  canRemoveMembers: boolean;
  /** The org's buildings, for picking which one is the hub (stock requests route to it). */
  buildings: { id: string; name: string }[];
  /** organizations.hub_location_id — the building satellite rooms ask for stock. */
  hubLocationId: string | null;
  aiUsage: {
    /** Micro-dollars. Same CreditState the sidebar and /settings/ai-usage read,
     *  so the three surfaces cannot show different numbers. */
    includedUsedMicros: number;
    includedMicros: number;
    pctUsed: number;
  };
  optimizationMode: OptimizationMode;
  /** AI-behavior controls (Settings → AI preferences). */
  aiBehavior: {
    /** savings.min_savings_pct as an integer percent (0 = off). */
    minSavingsPct: number;
    /** organizations.notify_daily_summary. */
    notifyDailySummary: boolean;
  };
  billing: {
    plan: BillingPlanId;
    extraCameras: number;
    status: BillingStatus;
    trialEndsAt: string | null;
    canManage: boolean; // canAdminister(role) — owner or manager
    /** `organizations.has_payment_method` — maintained by the webhook + checkout apply. */
    hasPaymentMethod: boolean;
    /** Live Stripe read of the default card, best-effort (null on a Stripe blip). */
    card: SavedCard | null;
  };
}

const TABS: { id: string; label: string; icon: IconKey }[] = [
  { id: 'workspace', label: 'Workspace', icon: 'gear' },
  { id: 'members', label: 'Members', icon: 'user' },
  { id: 'ai', label: 'AI preferences', icon: 'sparkle' },
  { id: 'thresholds', label: 'Stock rules', icon: 'alert' },
  { id: 'vendors', label: 'Vendors', icon: 'tag' },
  { id: 'billing', label: 'Billing', icon: 'invoice' },
];

export function SettingsClient({ bootstrap }: { bootstrap: SettingsBootstrap }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const planParam = searchParams.get('plan');
  const requestedPlan = isBillingPlan(planParam) ? planParam : undefined;
  const tabParam = searchParams.get('tab');
  const tab = TABS.some((section) => section.id === tabParam) ? tabParam! : 'workspace';

  return (
    <>
      <PageHeader
        title="Settings"
        subtitle="Manage your workspace, team, and how AI assists you."
        actions={
          <>
            <Link href="/settings/cameras" className="pm-btn" title="Manage cameras">
              Cameras
            </Link>
            <Link
              href="/settings/purchasing"
              className="pm-btn"
              title="Connect stores for ordering"
            >
              Purchasing
            </Link>
            <Link href="/settings/notifications" className="pm-btn" title="Notification settings">
              {I.bell}
              Notifications
            </Link>
          </>
        }
      />

      {/* Radix Tabs, wearing the existing `.pm-seg` chrome. The previous markup
          was a row of plain buttons — no tablist/tab roles, no aria-selected and
          no arrow-key movement, so keyboard and screen-reader users got seven
          unlabelled buttons. Panes still mount only when selected. */}
      <Tabs
        value={tab}
        onValueChange={(value) => {
          const params = new URLSearchParams(searchParams.toString());
          params.set('tab', value);
          params.delete('plan');
          router.replace(`/settings?${params.toString()}`, { scroll: false });
        }}
      >
        <TabsList aria-label="Settings sections" className="mb-5 flex-wrap">
          {TABS.map((s) => (
            <TabsTrigger key={s.id} value={s.id}>
              {s.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <div className="pm-settings-panes">
          <TabsContent value="workspace">
            <WorkspacePane
              org={bootstrap.orgRow}
              buildings={bootstrap.buildings}
              hubLocationId={bootstrap.hubLocationId}
              canManage={bootstrap.canManageOrg}
            />
          </TabsContent>
          <TabsContent value="members">
            <TeamManager
              members={bootstrap.members}
              pendingInvites={bootstrap.pendingInvites}
              currentUserId={bootstrap.currentUserId}
              canInvite={bootstrap.canManageTeam}
              canRemove={bootstrap.canRemoveMembers}
            />
          </TabsContent>
          <TabsContent value="ai">
            <AiPane
              usage={bootstrap.aiUsage}
              mode={bootstrap.optimizationMode}
              behavior={bootstrap.aiBehavior}
              canManage={bootstrap.canManageOrg}
            />
          </TabsContent>
          <TabsContent value="thresholds">
            <ThresholdsPane />
          </TabsContent>
          <TabsContent value="vendors">
            <VendorsPane canManage={bootstrap.canManageOrg} />
          </TabsContent>
          <TabsContent value="billing">
            <BillingPane
              key={requestedPlan}
              billing={bootstrap.billing}
              requestedPlan={requestedPlan}
            />
          </TabsContent>
        </div>
      </Tabs>
    </>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="pm-srow">
      <div className="pm-srow-k" style={{ minWidth: 200 }}>
        <div>{label}</div>
        {hint && (
          <div style={{ fontSize: 11.5, color: 'var(--pm-ink-3)', marginTop: 3, fontWeight: 500 }}>
            {hint}
          </div>
        )}
      </div>
      <div className="pm-srow-v" style={{ flex: 1 }}>
        {children}
      </div>
    </div>
  );
}

function PaneCard({
  title,
  sub,
  action,
  children,
}: {
  title: string;
  sub?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="pm-scard">
      <div
        className="pm-scard-h"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
      >
        <div>
          <div>{title}</div>
          {sub && (
            <div
              style={{ fontSize: 12.5, color: 'var(--pm-ink-2)', fontWeight: 500, marginTop: 3 }}
            >
              {sub}
            </div>
          )}
        </div>
        {action && <div>{action}</div>}
      </div>
      {children}
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: '100%',
  border: '1px solid var(--pm-line)',
  borderRadius: 10,
  padding: '9px 12px',
  fontSize: 14,
  fontFamily: 'inherit',
  color: 'var(--pm-ink)',
  background: 'var(--pm-elev)',
};

function WorkspacePane({
  org,
  buildings,
  hubLocationId,
  canManage,
}: {
  org: SettingsBootstrap['orgRow'];
  buildings: SettingsBootstrap['buildings'];
  hubLocationId: SettingsBootstrap['hubLocationId'];
  /** Owner or manager. Staff see the details read-only: PATCH /api/org refuses them. */
  canManage: boolean;
}) {
  const router = useRouter();
  const [name, setName] = useState(org.name);
  const [address, setAddress] = useState(org.address);
  const [taxId, setTaxId] = useState(org.tax_id);
  const [capacity, setCapacity] = useState(String(org.capacity ?? ''));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const trimmedName = name.trim();
  const dirty =
    trimmedName !== org.name ||
    address !== org.address ||
    taxId !== org.tax_id ||
    capacity !== String(org.capacity ?? '');
  const canSave = dirty && trimmedName.length > 0 && !saving;

  async function save() {
    setSaving(true);
    setErr(null);
    setSaved(false);
    try {
      const res = await fetch('/api/org', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          address,
          tax_id: taxId,
          capacity: capacity.trim() === '' ? 0 : Number(capacity),
        }),
      });
      const body = (await res.json()) as { ok: boolean; error?: { message: string } };
      if (!res.ok || !body.ok) {
        setErr(body.error?.message ?? 'Could not save changes.');
        setSaving(false);
        return;
      }
      setSaved(true);
      setSaving(false);
      // Re-run the server layout so the sidebar workspace name updates.
      router.refresh();
    } catch {
      setErr('Network error — try again.');
      setSaving(false);
    }
  }

  return (
    <>
      <PaneCard
        title="Workspace"
        sub="Organization name and contact info"
        action={
          canManage ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {saved && !dirty && (
                <span style={{ fontSize: 12.5, color: 'var(--pm-pos)', fontWeight: 600 }}>
                  Saved
                </span>
              )}
              <button
                type="button"
                className="pm-btn is-primary"
                disabled={!canSave}
                onClick={() => void save()}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          ) : null
        }
      >
        {!canManage && (
          <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)', paddingTop: 12 }}>
            An owner or manager changes these details.
          </div>
        )}
        {err && (
          <div role="alert" style={{ color: 'var(--pm-err)', fontSize: 13, paddingTop: 12 }}>
            {err}
          </div>
        )}
        <Field label="Organization name">
          <input
            style={inputStyle}
            readOnly={!canManage}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setSaved(false);
            }}
          />
        </Field>
        <Field label="Address">
          <input
            style={inputStyle}
            readOnly={!canManage}
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setSaved(false);
            }}
          />
        </Field>
        <Field label="Tax ID" hint="Used on POs & invoices">
          <input
            style={{ ...inputStyle, maxWidth: 240 }}
            readOnly={!canManage}
            value={taxId}
            onChange={(e) => {
              setTaxId(e.target.value);
              setSaved(false);
            }}
          />
        </Field>
        <Field label="Capacity" hint="Used to compute per-resident metrics">
          <input
            style={{ ...inputStyle, maxWidth: 120 }}
            type="number"
            min={0}
            readOnly={!canManage}
            value={capacity}
            onChange={(e) => {
              setCapacity(e.target.value);
              setSaved(false);
            }}
          />
        </Field>
      </PaneCard>
      <PaneCard
        title="Monitoring notice"
        sub="Print and post where your camera can see — many areas require it"
      >
        <Field label="Posting notice" hint="Tailored to your facility type">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Link href="/notice" target="_blank" className="pm-btn">
              View &amp; print
            </Link>
            <a href="/api/signage/pdf" className="pm-btn">
              Download PDF
            </a>
          </div>
        </Field>
      </PaneCard>
      <PaneCard title="Appearance" sub="Light, mid (navy rail), or full dark">
        <Field label="Theme">
          <div style={{ maxWidth: 300 }}>
            <ThemeToggle />
          </div>
        </Field>
      </PaneCard>
      <HubBuildingCard buildings={buildings} hubLocationId={hubLocationId} canManage={canManage} />
      <PaneCard title="Help us fix things" sub="Tell us what went wrong — we read every report">
        <Field label="Report a bug" hint="Opens a short form; you can attach a screenshot">
          <ReportBugButton />
        </Field>
      </PaneCard>
    </>
  );
}

/**
 * Pick which building is the org's hub — the one satellite rooms ask for stock from
 * (PM-341). Saves organizations.hub_location_id on change. Setting a hub routes incoming
 * requests to that building's inbox; without one, requests still work (they land unrouted
 * and are sourced org-wide at receipt) — we just nudge admins to pick one, and it needs 2+
 * buildings to be meaningful.
 */
function HubBuildingCard({
  buildings,
  hubLocationId,
  canManage,
}: {
  buildings: SettingsBootstrap['buildings'];
  hubLocationId: SettingsBootstrap['hubLocationId'];
  canManage: boolean;
}) {
  const router = useRouter();
  const [hub, setHub] = useState<string>(hubLocationId ?? '');
  // The value we know is persisted — revert here on a failed save, NOT the prop, which
  // lags a successful save until router.refresh() propagates the new value.
  const [lastSaved, setLastSaved] = useState<string>(hubLocationId ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function save(next: string) {
    setHub(next);
    setSaving(true);
    setErr(null);
    setSaved(false);
    try {
      const res = await fetch('/api/org', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hub_location_id: next === '' ? null : next }),
      });
      // A non-JSON error body (502/413 HTML) would throw here without the catch — treat it
      // as a plain failure, not a crash.
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        setErr(body?.error?.message ?? 'Could not save the hub building.');
        setHub(lastSaved);
        setSaving(false);
        return;
      }
      setLastSaved(next);
      setSaved(true);
      setSaving(false);
      router.refresh();
    } catch (e) {
      // Client-side logging is allowed (CLAUDE.md); don't laundry every fault into "network".
      console.error('hub save failed', e);
      setErr('Could not save — please try again.');
      setHub(lastSaved);
      setSaving(false);
    }
  }

  return (
    <PaneCard
      title="Hub building"
      sub="The building other rooms ask for stock — cross-building requests route here"
      action={
        saved && (
          <span style={{ fontSize: 12.5, color: 'var(--pm-pos)', fontWeight: 600 }}>Saved</span>
        )
      }
    >
      {err && (
        <div role="alert" style={{ color: 'var(--pm-err)', fontSize: 13, paddingTop: 12 }}>
          {err}
        </div>
      )}
      <Field label="Hub" hint="Satellite rooms send their stock requests to this building">
        <Select
          className="max-w-[300px]"
          value={hub}
          // Needs a hub AND at least one satellite to be useful, so require 2+ buildings —
          // matching the note below (and the select can't contradict its own guidance).
          disabled={!canManage || saving || buildings.length < 2}
          onChange={(e) => void save(e.target.value)}
        >
          <option value="">— No hub —</option>
          {buildings.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
      </Field>
      {buildings.length < 2 && (
        <div style={{ fontSize: 12.5, color: 'var(--pm-ink-2)', paddingTop: 8 }}>
          Stock requests need at least two buildings — a hub and the rooms that ask it.{' '}
          <Link href="/locations" className="pm-teal-link">
            Manage buildings
          </Link>
        </div>
      )}
    </PaneCard>
  );
}

function AiPane({
  usage,
  mode,
  behavior,
  canManage,
}: {
  usage: {
    includedUsedMicros: number;
    includedMicros: number;
    pctUsed: number;
  };
  mode: OptimizationMode;
  behavior: SettingsBootstrap['aiBehavior'];
  /** settings.write — staff lost it in 20260728012910. */
  canManage: boolean;
}) {
  const pct = usage.pctUsed;

  const [savingsPct, setSavingsPct] = useState(behavior.minSavingsPct);
  const [dailySummary, setDailySummary] = useState(behavior.notifyDailySummary);
  const [toast, setToast] = useState<string | null>(null);

  async function saveOrgSetting(key: string, value: unknown): Promise<boolean> {
    const res = await fetch('/api/org-settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, value }),
      cache: 'no-store',
    });
    if (res.status === 403) {
      setToast("Your role can't change settings");
      return false;
    }
    if (!res.ok) {
      setToast("Couldn't save — try again");
      return false;
    }
    setToast('Saved');
    return true;
  }

  async function changeSavings(next: number) {
    const prev = savingsPct;
    setSavingsPct(next);
    const ok = await saveOrgSetting('savings.min_savings_pct', next);
    if (!ok) setSavingsPct(prev);
  }

  async function changeDailySummary(next: boolean) {
    const prev = dailySummary;
    setDailySummary(next);
    const res = await fetch('/api/org', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notify_daily_summary: next }),
    });
    if (res.status === 403) {
      setDailySummary(prev);
      setToast('You don’t have access to change this. Ask an owner or manager.');
      return;
    }
    if (!res.ok) {
      setDailySummary(prev);
      setToast("Couldn't save — try again");
      return;
    }
    setToast('Saved');
  }

  return (
    <>
      <OptimizationModeSelect current={mode} canManage={canManage} />
      <PaneCard title="Argus assistant" sub="Configure how the assistant behaves">
        {!canManage && (
          <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)', marginBottom: 8 }}>
            An owner or manager changes these settings.
          </div>
        )}
        <Field
          label="Recommend cheaper suppliers"
          hint="Only suggest a switch when the savings are at least this much"
        >
          <Select
            className="max-w-[180px]"
            value={String(savingsPct)}
            onChange={(e) => void changeSavings(Number(e.target.value))}
            disabled={!canManage}
          >
            <option value="0">Off — show all</option>
            <option value="1">1%</option>
            <option value="2">2%</option>
            <option value="5">5%</option>
            <option value="10">10%</option>
          </Select>
        </Field>
        <Field label="Daily summary" hint="Email at 8:00 AM with overnight events">
          <label className="switch">
            <input
              type="checkbox"
              checked={dailySummary}
              onChange={(e) => void changeDailySummary(e.target.checked)}
            />
            <span />
          </label>
        </Field>
        {toast ? (
          <div role="status" style={{ marginTop: 4, fontSize: 13, color: 'var(--pm-ink-2)' }}>
            {toast}
          </div>
        ) : null}
      </PaneCard>
      <PaneCard
        title="AI usage"
        sub={`${formatArgusTokens(usage.includedUsedMicros)} of ${formatArgusTokens(usage.includedMicros)} included AI used this month (${pct}%)`}
      >
        <div
          style={{
            height: 8,
            background: 'var(--pm-line-soft)',
            borderRadius: 999,
            overflow: 'hidden',
            marginTop: 14,
          }}
        >
          <div
            style={{
              width: `${pct}%`,
              height: '100%',
              background: 'var(--pm-aqua)',
              borderRadius: 999,
            }}
          />
        </div>
        <div style={{ marginTop: 12, color: 'var(--pm-ink-2)', fontSize: 12.5 }}>
          One action = a single call to Claude — each camera detection, invoice scan, or chat
          request. Manage your monthly cap on the{' '}
          <Link href="/settings/ai-usage" className="pm-teal-link">
            AI usage page
          </Link>
          .
        </div>
      </PaneCard>
    </>
  );
}

function ThresholdsPane() {
  return (
    <PaneCard title="Stock rules" sub="How target levels are set">
      <div style={{ padding: '6px 0', color: 'var(--pm-ink-2)', fontSize: 13, lineHeight: 1.6 }}>
        <p style={{ marginTop: 0 }}>
          Each item has its own <b>Reorder when below</b> level. Set or change it from the
          item&apos;s page in{' '}
          <Link href="/inventory" className="pm-teal-link">
            Inventory
          </Link>
          . New items get a starting level during onboarding, derived from your facility type and
          typical activity volume.
        </p>
        <p style={{ marginBottom: 0, color: 'var(--pm-ink-3)' }}>
          Editable category-level targets (e.g. &ldquo;14 days of supply for Hygiene&rdquo;) are on
          the roadmap.
        </p>
      </div>
    </PaneCard>
  );
}

interface VendorRow {
  id: string;
  name: string;
  website: string | null;
  default_lead_days: number;
  is_default: boolean;
  trust_score: number;
}

interface VendorPage {
  items: VendorRow[];
  total: number;
  offset: number;
  limit: number;
}

interface VendorCreateInput {
  name: string;
  website: string | null;
  default_lead_days: number;
}

interface VendorPatchInput {
  id: string;
  patch: Partial<Pick<VendorRow, 'default_lead_days' | 'is_default'>>;
}

class VendorRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function vendorRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean;
    data?: T;
    error?: { message?: string };
  } | null;
  if (!response.ok || !body?.ok || body.data === undefined) {
    throw new VendorRequestError(body?.error?.message ?? 'Vendor request failed.', response.status);
  }
  return body.data;
}

const VENDOR_PAGE_SIZE = 50;

function loadVendorPage(offset: number): Promise<VendorPage> {
  const params = new URLSearchParams({ limit: String(VENDOR_PAGE_SIZE), offset: String(offset) });
  return vendorRequest<VendorPage>(`/api/vendors?${params.toString()}`);
}

// Normalize a stored vendor website (often scheme-less, e.g. "uline.com") to a
// safe absolute http(s) URL, or null. Mirrors safeVendorWebsite in past-orders-tab.
function vendorHref(url: string | null): string | null {
  if (!url) return null;
  const t = url.trim();
  if (t.startsWith('//') || t.startsWith('\\')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^https?:\/\//i.test(t)) return null;
  const candidate = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  try {
    return new URL(candidate).href;
  } catch {
    return null;
  }
}

function VendorsPane({ canManage }: { canManage: boolean }) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [offset, setOffset] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [website, setWebsite] = useState('');
  const [leadDays, setLeadDays] = useState('3');
  const vendorKey = queryKeys.vendors(offset, VENDOR_PAGE_SIZE);
  const vendorsQuery = useQuery({
    queryKey: vendorKey,
    queryFn: () => loadVendorPage(offset),
    staleTime: 60_000,
  });
  const vendors = vendorsQuery.data?.items;

  function failureMessage(status: number, fallback: string, msg?: string): string {
    if (status === 403) return 'Your role can’t manage vendors.';
    return msg ?? fallback;
  }

  const addMutation = useMutation({
    mutationFn: async (input: VendorCreateInput) => {
      const created = await vendorRequest<Partial<VendorRow>>('/api/vendors', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      return {
        id: created.id ?? `vendor-${Date.now()}`,
        name: created.name ?? input.name,
        website: input.website,
        default_lead_days: created.default_lead_days ?? input.default_lead_days,
        is_default: created.is_default ?? false,
        trust_score: created.trust_score ?? 80,
      } satisfies VendorRow;
    },
    onMutate: async (input) => {
      setActionError(null);
      await queryClient.cancelQueries({ queryKey: ['vendors'] });
      const previous = queryClient.getQueryData<VendorPage>(vendorKey);
      const optimisticId = `optimistic-${Date.now()}`;
      queryClient.setQueryData<VendorPage>(vendorKey, (current) => ({
        items: [
          {
            id: optimisticId,
            name: input.name,
            website: input.website,
            default_lead_days: input.default_lead_days,
            is_default: false,
            trust_score: 80,
          },
          ...(current?.items ?? []),
        ].slice(0, VENDOR_PAGE_SIZE),
        total: (current?.total ?? 0) + 1,
        offset,
        limit: VENDOR_PAGE_SIZE,
      }));
      return { previous, optimisticId };
    },
    onSuccess: (created, _input, context) => {
      queryClient.setQueryData<VendorPage>(vendorKey, (current) =>
        current
          ? {
              ...current,
              items: current.items.map((vendor) =>
                vendor.id === context.optimisticId ? created : vendor,
              ),
            }
          : current,
      );
      setName('');
      setWebsite('');
      setLeadDays('3');
    },
    onError: (error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(vendorKey, context.previous);
      const status = error instanceof VendorRequestError ? error.status : 0;
      setActionError(failureMessage(status, 'Could not add vendor.', error.message));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['vendors'] }),
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, patch }: VendorPatchInput) =>
      vendorRequest<Partial<VendorRow>>(`/api/vendors/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      }),
    onMutate: async ({ id, patch }) => {
      setActionError(null);
      await queryClient.cancelQueries({ queryKey: ['vendors'] });
      const previous = queryClient.getQueryData<VendorPage>(vendorKey);
      queryClient.setQueryData<VendorPage>(vendorKey, (current) =>
        current
          ? {
              ...current,
              items: current.items.map((vendor) => ({
                ...vendor,
                ...(patch.is_default ? { is_default: vendor.id === id } : {}),
                ...(vendor.id === id ? patch : {}),
              })),
            }
          : current,
      );
      return { previous };
    },
    onError: (error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(vendorKey, context.previous);
      const status = error instanceof VendorRequestError ? error.status : 0;
      setActionError(failureMessage(status, 'Could not update vendor.', error.message));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['vendors'] }),
  });

  const removeMutation = useMutation({
    mutationFn: (vendor: VendorRow) =>
      vendorRequest<{ deleted: boolean }>(`/api/vendors/${vendor.id}`, { method: 'DELETE' }),
    onMutate: async (vendor) => {
      setActionError(null);
      await queryClient.cancelQueries({ queryKey: ['vendors'] });
      const previous = queryClient.getQueryData<VendorPage>(vendorKey);
      queryClient.setQueryData<VendorPage>(vendorKey, (current) =>
        current
          ? {
              ...current,
              items: current.items.filter((item) => item.id !== vendor.id),
              total: Math.max(0, current.total - 1),
            }
          : current,
      );
      return { previous };
    },
    onError: (error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(vendorKey, context.previous);
      const status = error instanceof VendorRequestError ? error.status : 0;
      setActionError(failureMessage(status, 'Could not remove vendor.', error.message));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['vendors'] }),
  });

  const busy = addMutation.isPending || patchMutation.isPending || removeMutation.isPending;
  const queryError = vendorsQuery.error instanceof Error ? vendorsQuery.error.message : null;
  const error = actionError ?? queryError;

  function addVendor() {
    const trimmed = name.trim();
    if (!trimmed) return;
    addMutation.mutate({
      name: trimmed,
      website: website.trim() ? website.trim() : null,
      default_lead_days: Number(leadDays) || 3,
    });
  }

  function patchVendor(id: string, patch: VendorPatchInput['patch']) {
    patchMutation.mutate({ id, patch });
  }

  async function removeVendor(v: VendorRow) {
    const okGo = await confirm({
      title: `Remove ${v.name}?`,
      description: 'Removes the vendor from your list. Past prices and orders are unaffected.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!okGo) return;
    removeMutation.mutate(v);
  }

  return (
    <>
      {!canManage && (
        <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)', marginBottom: 12 }}>
          An owner or manager manages the vendor list.
        </div>
      )}
      {canManage && (
        <PaneCard title="Add a vendor" sub="Suppliers ProcureMate can price and order from">
          <Field label="Name">
            <input
              style={inputStyle}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Uline"
            />
          </Field>
          <Field label="Website" hint="Optional — used for price research">
            <input
              style={inputStyle}
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder="https://…"
            />
          </Field>
          <Field label="Lead time (days)">
            <input
              style={{ ...inputStyle, maxWidth: 120 }}
              type="number"
              min={0}
              max={90}
              value={leadDays}
              onChange={(e) => setLeadDays(e.target.value)}
            />
          </Field>
          <div style={{ paddingTop: 8 }}>
            <button
              type="button"
              className="pm-btn is-primary"
              disabled={busy || name.trim().length === 0}
              onClick={() => void addVendor()}
            >
              Add vendor
            </button>
          </div>
        </PaneCard>
      )}

      <PaneCard
        title="Your vendors"
        sub={vendorsQuery.data ? `${vendorsQuery.data.total} on file` : 'Loading…'}
      >
        {error && (
          <div role="alert" style={{ color: 'var(--pm-err)', fontSize: 13, paddingBottom: 8 }}>
            {error}
          </div>
        )}
        {vendors?.length === 0 && (
          <div style={{ fontSize: 13, color: 'var(--pm-ink-2)', padding: '8px 0' }}>
            No vendors yet. Add one above, or they&apos;ll appear automatically as price research
            finds them.
          </div>
        )}
        {vendorsQuery.isPending &&
          [0, 1, 2].map((row) => <Skeleton key={row} style={{ height: 52, margin: '10px 0' }} />)}
        {vendors?.map((v) => {
          const href = vendorHref(v.website);
          return (
            <div
              key={v.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '10px 0',
                borderTop: '1px solid var(--pm-line-soft)',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ flex: 1, minWidth: 160 }}>
                <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
                  {v.name}
                  {v.is_default && <span className="pm-pill is-aqua">Default</span>}
                </div>
                {href && (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="pm-teal-link"
                    style={{ fontSize: 12.5 }}
                  >
                    {v.website?.replace(/^https?:\/\//, '')}
                  </a>
                )}
              </div>
              <label
                style={{
                  fontSize: 12.5,
                  color: 'var(--pm-ink-2)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                Lead
                <input
                  type="number"
                  min={0}
                  max={90}
                  defaultValue={v.default_lead_days}
                  disabled={busy || !canManage}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 0 && n !== v.default_lead_days) {
                      void patchVendor(v.id, { default_lead_days: n });
                    }
                  }}
                  style={{ ...inputStyle, width: 64, padding: '4px 8px' }}
                  aria-label={`Lead time in days for ${v.name}`}
                />
                d
              </label>
              {canManage && !v.is_default && (
                <button
                  type="button"
                  className="pm-btn"
                  disabled={busy}
                  onClick={() => void patchVendor(v.id, { is_default: true })}
                >
                  Make default
                </button>
              )}
              {canManage && (
                <button
                  type="button"
                  className="pm-btn"
                  disabled={busy}
                  onClick={() => void removeVendor(v)}
                >
                  Remove
                </button>
              )}
            </div>
          );
        })}
        {vendorsQuery.data && vendorsQuery.data.total > VENDOR_PAGE_SIZE && (
          <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 12 }}>
            <button
              type="button"
              className="pm-btn"
              disabled={offset === 0 || vendorsQuery.isFetching}
              onClick={() => setOffset((current) => Math.max(0, current - VENDOR_PAGE_SIZE))}
            >
              Previous
            </button>
            <span style={{ fontSize: 12.5, color: 'var(--pm-ink-3)', alignSelf: 'center' }}>
              {offset + 1}–{Math.min(offset + VENDOR_PAGE_SIZE, vendorsQuery.data.total)} of{' '}
              {vendorsQuery.data.total}
            </span>
            <button
              type="button"
              className="pm-btn"
              disabled={
                offset + VENDOR_PAGE_SIZE >= vendorsQuery.data.total || vendorsQuery.isFetching
              }
              onClick={() => setOffset((current) => current + VENDOR_PAGE_SIZE)}
            >
              Next
            </button>
          </div>
        )}
      </PaneCard>
    </>
  );
}

/**
 * Renders `billingAction` (lib/billing/billing-action.ts — one obvious action per
 * billing state). "Card on file" is the DB flag OR a live card read: the flag is
 * what the webhook / checkout apply maintain, so a Stripe blip on the card read
 * can't turn "Manage billing" into a second "Add payment method" checkout.
 */
function BillingPane({
  billing,
  requestedPlan,
}: {
  billing: SettingsBootstrap['billing'];
  requestedPlan?: BillingPlanId;
}) {
  const cardOnFile = billing.hasPaymentMethod || billing.card !== null;
  const action = billingAction(billing.status, cardOnFile);
  const canChangePlan =
    billing.canManage && (billing.status === 'active' || billing.status === 'trialing');
  const [checkoutOpen, setCheckoutOpen] = useState(
    Boolean(requestedPlan && billing.canManage && action.kind === 'checkout'),
  );
  const [changeOpen, setChangeOpen] = useState(
    Boolean(
      requestedPlan && requestedPlan !== billing.plan && canChangePlan && action.kind === 'portal',
    ),
  );
  const [selectedPlan, setSelectedPlan] = useState(requestedPlan ?? billing.plan);
  const selectedExtraCameras = selectedPlan === billing.plan ? billing.extraCameras : 0;

  const trialEndsLabel = billing.trialEndsAt
    ? new Date(billing.trialEndsAt).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : null;
  // The SAME timing the checkout modal below is given. These disagreed: the
  // fine print was built from `trialEndsLabel` alone, so a past_due / canceled /
  // locked org — the trial long over — read "starting <a date in the past>"
  // (or "when your free trial ends") immediately above a modal saying
  // "starting today". One screen, two answers, in a legal notice.
  const checkoutTiming: DisclosureTiming =
    billing.status !== 'trialing'
      ? { kind: 'immediate' }
      : trialEndsLabel
        ? { kind: 'first_charge', date: trialEndsLabel }
        : { kind: 'at_trial_end' };
  const disclosure = autoRenewalDisclosure(
    action.kind === 'portal' ? { kind: 'ongoing' } : checkoutTiming,
    billing,
  );

  return (
    <>
      <PaneCard
        title={BILLING_PLANS[billing.plan].name}
        sub={`${formatUsd(monthlyPlanUsd(billing.plan, billing.extraCameras))}/month`}
      >
        <div style={{ padding: '14px 0 4px', display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
            <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.02em' }}>
              {formatUsd(monthlyPlanUsd(billing.plan, billing.extraCameras))}/month
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--pm-ink-2)' }}>for your organization</div>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
            Unlimited rooms, buildings and users.{' '}
            {billing.plan === 'pro'
              ? `${1 + billing.extraCameras} camera(s) included in your selected total.`
              : 'Manual intake and inventory tracking.'}
          </div>
          <BillingStatusBadge status={billing.status} trialEndsLabel={trialEndsLabel} />
          {canChangePlan && (action.kind === 'portal' || billing.plan === 'starter') && (
            <button
              type="button"
              className={billing.plan === 'starter' ? 'pm-btn is-primary' : 'pm-btn'}
              onClick={() => {
                if (billing.plan === 'starter') setSelectedPlan('pro');
                if (action.kind === 'checkout') setCheckoutOpen(true);
                else setChangeOpen(!changeOpen);
              }}
            >
              {changeOpen
                ? 'Close plan options'
                : billing.plan === 'starter'
                  ? 'Upgrade to Pro'
                  : 'Change plan or cameras'}
            </button>
          )}
          {changeOpen && (
            <LazyCheckoutWithConsent
              timing={{ kind: 'ongoing' }}
              initialPlan={selectedPlan}
              initialExtraCameras={selectedExtraCameras}
              changeExisting
            />
          )}
        </div>
      </PaneCard>

      <PaneCard title="Payment">
        <div style={{ padding: '14px 0 4px', display: 'grid', gap: 10 }}>
          {!billing.canManage && (
            <div style={{ fontSize: 13, color: 'var(--pm-ink-2)' }}>
              You don’t have access to manage billing. Ask an owner or manager.
            </div>
          )}
          {billing.canManage && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {action.kind === 'portal' ? (
                <PortalButton label={action.label} busyLabel="Loading…" className="pm-btn" />
              ) : (
                <>
                  <button
                    type="button"
                    className="pm-btn is-primary"
                    onClick={() => setCheckoutOpen(true)}
                  >
                    {action.label}
                  </button>
                  {action.secondaryPortal && (
                    <PortalButton
                      label="Update card or view invoices"
                      busyLabel="Loading…"
                      className="pm-btn is-ghost"
                    />
                  )}
                </>
              )}
            </div>
          )}
          {billing.canManage && billing.card && (
            <SavedCardLine
              card={billing.card}
              firstChargeLabel={billing.status !== 'active' ? trialEndsLabel : null}
            />
          )}
          {billing.canManage && billing.status !== 'active' && (
            <p style={{ fontSize: 11.5, lineHeight: 1.5, color: 'var(--pm-ink-3)', margin: 0 }}>
              {disclosure}
            </p>
          )}
        </div>
      </PaneCard>

      {checkoutOpen && (
        <CheckoutModal
          billing={{ ...billing, plan: selectedPlan, extraCameras: selectedExtraCameras }}
          timing={checkoutTiming}
          onClose={() => setCheckoutOpen(false)}
        />
      )}
    </>
  );
}

function CheckoutModal({
  timing,
  billing,
  onClose,
}: {
  timing: DisclosureTiming;
  billing: SettingsBootstrap['billing'];
  onClose: () => void;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="checkout-modal-title"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.55)',
        display: 'grid',
        placeItems: 'center',
        zIndex: 1000,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: 'var(--pm-elev)',
          color: 'var(--pm-ink)',
          padding: 20,
          borderRadius: 18,
          maxWidth: 640,
          width: '94vw',
          maxHeight: '92vh',
          overflow: 'auto',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 id="checkout-modal-title" style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>
            Add payment method
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{
              background: 'none',
              border: 'none',
              fontSize: 22,
              color: 'var(--pm-ink-3)',
              cursor: 'pointer',
            }}
          >
            ×
          </button>
        </div>
        <div style={{ marginTop: 12 }}>
          <CheckoutMount timing={timing} billing={billing} />
        </div>
      </div>
    </div>
  );
}

function CheckoutMount({
  timing,
  billing,
}: {
  timing: DisclosureTiming;
  billing: SettingsBootstrap['billing'];
}) {
  // Match /billing/locked: a render-time throw inside <EmbeddedCheckout> must degrade
  // gracefully here too, not blank the settings tree.
  return (
    <CheckoutErrorBoundary
      fallback={
        <p style={{ fontSize: 13, lineHeight: 1.6 }}>
          We couldn’t load the payment form. Please refresh the page, or email{' '}
          <a href="mailto:support@procuremateai.com">support@procuremateai.com</a> and we’ll help.
        </p>
      }
    >
      {/* `surface`, not `onLight`: this modal is themeable (var(--pm-elev)). */}
      <LazyCheckoutWithConsent
        tone="surface"
        timing={timing}
        initialPlan={billing.plan}
        initialExtraCameras={billing.extraCameras}
      />
    </CheckoutErrorBoundary>
  );
}

function BillingStatusBadge({
  status,
  trialEndsLabel,
}: {
  status: SettingsBootstrap['billing']['status'];
  trialEndsLabel: string | null;
}) {
  const label = (() => {
    switch (status) {
      case 'active':
        return 'Active';
      case 'trialing':
        return trialEndsLabel ? `Trial — ends ${trialEndsLabel}` : 'Trial';
      case 'past_due':
        return 'Payment failed';
      case 'canceled':
        return 'Canceled';
      case 'locked':
        return 'Locked';
    }
  })();
  const tone =
    status === 'active'
      ? 'var(--pm-pos)'
      : status === 'trialing'
        ? 'var(--pm-teal)'
        : 'var(--pm-err)';
  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 12.5,
        color: tone,
      }}
    >
      <span
        aria-hidden
        style={{ width: 8, height: 8, borderRadius: 99, background: tone, display: 'inline-block' }}
      />
      <span style={{ fontWeight: 500 }}>{label}</span>
    </div>
  );
}
